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
  count,
  createDb,
  createMemoryHarness,
  createMemoryUrlAdapter,
  createOfflineTransport,
  defineDerivedValue,
  defineDerivedView,
  defineSurface,
  defineView,
  eq,
  include,
  localSingleton,
  localTable,
  table,
  urlParam,
  type BroadcastChannelLike,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter } from "@doeixd/uivm-planner/router";
import {
  activeKeyedListCount,
  createDraft,
  createTxState,
  effect,
  flush,
  h,
  mount,
  mountSurface,
  useStream,
  useValue,
} from "../src/index.js";
import { routerLink, routerOutlet } from "../src/router.js";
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
    expect(toggleBtn.textContent).toContain("0 queries");

    // Mount view & mutate while devtools is attached
    const mounted = harness.client.mount(view);
    await harness.flush();
    await harness.client.tx.patch(todos, "t1", { done: true }).when("settled");
    await harness.flush();

    expect(toggleBtn.textContent).toContain("1 query");

    // Open drawer -> Queries tab displays source + expandable live row JSON
    toggleBtn.click();
    expect(dt.isOpen()).toBe(true);
    const panel = root.querySelector("[data-uivm-devtools-panel]")!;
    expect(panel.textContent).toContain("Sync v1");
    expect(panel.textContent).toContain("devtoolsTodos");
    expect(panel.textContent).toContain("Source · todos");
    expect(panel.textContent).toContain("1 row");
    // Expanding query card reveals live sample rows JSON
    (panel.querySelector('[data-uivm-cut] .uvdt-ch') as HTMLElement).click();
    expect(panel.textContent).toContain("Inspect me");

    // Switch to Activity tab -> displays plain-English summaries, protocol type on expand, filters, and Clear log
    (root.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain("Query started");
    expect(panel.textContent).toContain("Sent update");
    expect(panel.textContent).toContain("Saved");
    (panel.querySelector('[data-uivm-event="cut:mount"] .uvdt-ev-row') as HTMLElement).click();
    expect(panel.textContent).toContain("cut:mount");

    // Filter to writes only -> hides cut:mount, keeps mutation:*
    (root.querySelector('[data-uivm-devtools-filter="writes"]') as HTMLButtonElement).click();
    expect(panel.querySelectorAll('[data-uivm-event="cut:mount"]').length).toBe(0);
    expect(panel.querySelectorAll('[data-uivm-event="mutation:ack"]').length).toBeGreaterThan(0);

    // Clear log button empties recorded events
    (root.querySelector('[data-uivm-devtools-clear]') as HTMLButtonElement).click();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(0);

    // Switch to State tab -> displays local tables + inline singleton value + expandable JSON
    (root.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain("route");
    expect(panel.textContent).toContain("Single record");
    expect(panel.textContent).toContain("projectId:");
    expect(panel.textContent).toContain('"p1"');
    (panel.querySelector('[data-uivm-local-table="route"] .uvdt-ch') as HTMLElement).click();
    expect(panel.textContent).toContain("Current state");

    // Toggle light/dark theme in header
    const dtRoot = root.querySelector("[data-uivm-devtools]") as HTMLElement;
    expect(dt.getTheme()).toBe("dark");
    expect(dtRoot.getAttribute("data-theme")).toBe("dark");
    (root.querySelector('[data-uivm-devtools-theme]') as HTMLButtonElement).click();
    expect(dt.getTheme()).toBe("light");
    expect(dtRoot.getAttribute("data-theme")).toBe("light");
    dt.setTheme("dark");
    expect(dt.getTheme()).toBe("dark");

    // Escape closes the open drawer
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(dt.isOpen()).toBe(false);

    // Dragging the launcher moves it without opening the drawer
    const launcher = root.querySelector("[data-uivm-devtools-toggle]") as HTMLButtonElement;
    launcher.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointermove", { clientX: 180, clientY: 140, bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointerup", { clientX: 180, clientY: 140, bubbles: true }));
    launcher.click();
    expect(dt.isOpen()).toBe(false);
    expect(dtRoot.style.left).not.toBe("auto");

    dt.unmount();
    expect(root.querySelector("[data-uivm-devtools]")).toBeNull();

    mounted.dispose();
    await harness.dispose();
  });
});

describe("useValue, useStream, and local-only views", () => {
  it("reads localSingleton column-granularly via useValue without touching unrelated bindings", async () => {
    const ui = localSingleton("ui", { theme: "dark", chord: "", open: false });
    const db = createDb({ ui });
    const harness = createMemoryHarness({
      views: [],
      tables: [],
      localTables: db.localTables,
    });
    const bound = db.bind(harness.client);

    let themeReads = 0;
    let chordReads = 0;

    const handle = mount(root, () => {
      const uiState = useValue(bound.ui);
      return h.div([
        h.span([h.Id("theme")], [h.text(() => {
          themeReads++;
          return uiState().theme;
        })]),
        h.span([h.Id("chord")], [h.text(() => {
          chordReads++;
          return uiState().chord;
        })]),
      ]);
    });

    expect(root.querySelector("#theme")!.textContent).toBe("dark");
    expect(root.querySelector("#chord")!.textContent).toBe("");
    const initialThemeReads = themeReads;

    // Updating `chord` updates #chord synchronously and does NOT re-run #theme!
    bound.ui.set({ chord: "g" });
    expect(root.querySelector("#chord")!.textContent).toBe("g");
    expect(themeReads).toBe(initialThemeReads);

    const chordReadsBefore = chordReads;
    bound.ui.set({ theme: "light" });
    expect(root.querySelector("#theme")!.textContent).toBe("light");
    expect(chordReads).toBe(chordReadsBefore);

    handle.unmount();
    // Subsequent updates after unmount do not throw or leak
    bound.ui.set({ chord: "x" });
    await harness.dispose();
  });

  it("mounts local-only views with 0 server cuts and observes them via useStream & useValue(count)", async () => {
    interface Toast {
      id: string;
      message: string;
    }
    const toasts = localTable<Toast>("toasts", { key: "id" });
    const toastsView = defineView({
      name: "localToasts",
      tables: { toasts },
      query: (q, t) =>
        q
          .from({ toasts: t.toasts })
          .select(({ toasts: item }) => ({ id: item.id, message: item.message }))
          .orderBy(({ toasts: item }) => item.id),
    });

    const harness = createMemoryHarness({
      views: [],
      tables: [],
      localTables: [toasts],
    });

    const mounted = harness.client.mount(toastsView);
    expect(harness.server.stats().subscribeCount).toBe(0);
    expect(harness.server.stats().activeCuts).toBe(0);

    const handle = mount(root, () => {
      const count = useValue(mounted.count);
      const stream = useStream(mounted);
      return h.div([
        h.span([h.Id("cnt")], [h.text(() => count())]),
        h.span([h.Id("rows")], [h.text(() => stream.rows().map((r) => r.message).join(","))]),
        h.list(mounted, {
          tag: "ul",
          disposeStream: false,
          render: (entry) =>
            h.li([h.matchEntry(entry, { onSuccess: (t) => h.text(() => t().message) })]),
        }),
      ]);
    });

    expect(root.querySelector("#cnt")!.textContent).toBe("0");
    harness.client.tx.insert(toasts, { id: "t1", message: "Saved" });
    harness.client.tx.insert(toasts, { id: "t2", message: "Synced" });
    expect(root.querySelector("#cnt")!.textContent).toBe("2");
    expect(root.querySelector("#rows")!.textContent).toBe("Saved,Synced");
    expect(root.querySelectorAll("li").length).toBe(2);

    harness.client.tx.delete(toasts, "t1");
    expect(root.querySelector("#cnt")!.textContent).toBe("1");
    expect(root.querySelector("#rows")!.textContent).toBe("Synced");

    handle.unmount();
    mounted.dispose();
    expect(activeKeyedListCount()).toBe(0);
    expect(harness.server.stats().subscribeCount).toBe(0);
    await harness.dispose();
  });

  it("auto-tracks callable singletons, mounted.count(), nested streams, localTable streams, and client.status() with zero useValue/untrack", async () => {
    interface Todo {
      id: string;
      title: string;
    }
    interface Comment {
      id: string;
      todoId: string;
      body: string;
    }
    interface Toast {
      id: string;
      message: string;
    }
    const todos = table<Todo>("todos", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });
    const ui = localSingleton("ui", { chord: "", theme: "dark" });
    const toasts = localTable<Toast>("toasts", { key: "id" });
    const db = createDb({ todos, comments, ui, toasts });

    const view = defineView({
      name: "autoTrackTodos",
      tables: { todos, comments },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: todo }) => ({
            id: todo.id,
            title: todo.title,
            comments: include(
              q
                .from({ comments: t.comments })
                .where(({ comments: c }) => eq(c.todoId, todo.id))
                .select(({ comments: c }) => ({ id: c.id, body: c.body })),
            ),
          }))
          .orderBy(({ todos: todo }) => todo.id),
    });

    const harness = createMemoryHarness({
      views: [view],
      tables: db,
      localTables: db.localTables,
      initialData: {
        todos: [{ id: "t1", title: "Ship auto-tracking" }],
        comments: [{ id: "c1", todoId: "t1", body: "First!" }],
      },
    });
    const bound = db.bind(harness.client);
    const mounted = harness.client.mount(view);
    await harness.flush();

    let themeReads = 0;
    const handle = mount(root, () =>
      h.div([
        h.span([h.Id("theme")], [h.text(() => {
          themeReads++;
          return bound.ui().theme;
        })]),
        h.span([h.Id("chord")], [h.text(() => bound.ui().chord)]),
        h.span([h.Id("count")], [h.text(() => mounted.count())]),
        h.span([h.Id("cuts")], [h.text(() => harness.client.status().activeCuts)]),
        h.list(mounted, {
          tag: "ul",
          attrs: h.Id("todos"),
          render: (entry, key) =>
            h.li([h.DataKey(key)], [
              h.matchEntry(entry, {
                onSuccess: (todo) => [
                  h.span([h.Class("c-count")], [h.text(() => todo().comments.keys().length)]),
                  h.list(() => todo().comments, {
                    tag: "ul",
                    attrs: h.Class("c-list"),
                    render: (c) =>
                      h.li([h.matchEntry(c, { onSuccess: (v) => h.text(() => v().body) })]),
                  }),
                ],
              }),
            ]),
        }),
        h.list(bound.toasts, {
          tag: "div",
          attrs: h.Id("toasts"),
          render: (entry) =>
            h.span([h.matchEntry(entry, { onSuccess: (t) => h.text(() => t().message) })]),
        }),
      ]),
    );

    expect(root.querySelector("#theme")!.textContent).toBe("dark");
    expect(root.querySelector("#count")!.textContent).toBe("1");
    expect(root.querySelector("#cuts")!.textContent).toBe("1");
    expect(root.querySelector(".c-count")!.textContent).toBe("1");
    expect(root.querySelectorAll(".c-list li").length).toBe(1);

    // Column-granular auto-tracking: updating chord does NOT re-read theme!
    const themeReadsBefore = themeReads;
    bound.ui.set({ chord: "g" });
    expect(root.querySelector("#chord")!.textContent).toBe("g");
    expect(themeReads).toBe(themeReadsBefore);

    // Direct localTable stream renders with 0 views & 0 extra server cuts!
    bound.toasts.insert({ id: "toast-1", message: "Saved!" });
    expect(root.querySelector("#toasts")!.textContent).toBe("Saved!");
    expect(harness.server.stats().subscribeCount).toBe(1);

    // Nested include() stream count updates reactively with 0 untrack / 0 useStream!
    harness.server.insert(comments, { id: "c2", todoId: "t1", body: "Second!" });
    await harness.flush();
    expect(root.querySelector(".c-count")!.textContent).toBe("2");
    expect(root.querySelectorAll(".c-list li").length).toBe(2);

    handle.unmount();
    mounted.dispose();
    expect(activeKeyedListCount()).toBe(0);
    await harness.dispose();
  });

  it("supports client.status() with offline transport, declarative broadcast/persist traits, defineDerivedView, createDraft, and router upgrades", async () => {
    interface Project {
      id: string;
      name: string;
    }
    interface Issue {
      id: string;
      projectId: string;
      title: string;
      priority: "low" | "high";
    }
    const projects = table<Project>("projects", { key: "id" });
    const issues = table<Issue>("issues", {
      key: "id",
      validate: (r) => (r.title.trim().length >= 3 ? true : [{ path: "title", message: "Min 3 chars" }]),
    });
    const filters = localSingleton("filters", { search: "" }, { broadcast: true });
    const modal = localSingleton("modal", { open: false }); // tab-local (broadcast omitted)
    const draftSingleton = localSingleton("issueDraft", { title: "", priority: "low" as "low" | "high" });
    const prefs = localSingleton("prefs", { mode: "dark" }, { persist: "test:prefs", broadcast: true });
    const db = createDb({ projects, issues, filters, modal, draftSingleton, prefs });

    const allProjects = defineView({
      name: "dProjects",
      tables: { projects },
      query: (q, t) =>
        q.from({ projects: t.projects }).select(({ projects: p }) => ({ id: p.id, name: p.name })).orderBy(({ projects: p }) => p.id),
    });
    const projectStats = defineView({
      name: "dStats",
      tables: { issues },
      query: (q, t) =>
        q.from({ issues: t.issues }).groupBy(({ issues: i }) => i.projectId).select(({ issues: i }) => ({ projectId: i.projectId, total: count(i.id) })),
    });
    const allIssues = defineView({
      name: "dIssues",
      tables: { issues },
      query: (q, t) =>
        q.from({ issues: t.issues }).select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title, priority: i.priority })).orderBy(({ issues: i }) => i.id),
    });

    // Derived views: filter issues locally + enrich projects with grouped counts
    const filteredIssues = defineDerivedView({
      name: "dFilteredIssues",
      from: allIssues,
      state: { filters },
      filter: (row, { filters: f }) =>
        !f.search.trim() || row.title.toLowerCase().includes(f.search.trim().toLowerCase()),
    });
    const enrichedProjects = defineDerivedView({
      name: "dEnrichedProjects",
      from: allProjects,
      with: { stats: projectStats },
      map: (p, { stats }) => ({
        ...p,
        issueCount: Number(stats.find((s) => s.projectId === p.id)?.total ?? 0),
      }),
    });

    const ListSurface = defineSurface(
      {
        views: { projects: enrichedProjects, issues: filteredIssues },
        writes: { issues },
        state: { draft: draftSingleton },
      },
      (req) => {
        const draft = createDraft(req.state.draft);
        return h.div([
          h.span([h.Id("unfiltered-cnt")], [h.text(() => req.views.issues.parent.count())]),
          h.span([h.Id("filtered-cnt")], [h.text(() => req.views.issues.count())]),
          h.list(req.views.projects, {
            tag: "ul",
            attrs: h.Id("proj-list"),
            render: (entry) =>
              h.li([h.matchEntry(entry, { onSuccess: (p) => h.text(() => `${p().name}:${p().issueCount}`) })]),
          }),
          h.form(
            [
              h.Id("draft-form"),
              h.OnSubmit((e) => {
                e.preventDefault();
                draft.submit(
                  issues,
                  { id: "i-new", projectId: "p1", title: draft().title, priority: draft().priority },
                  (valid) => req.writes.issues.insert(valid),
                  { reset: true },
                );
              }),
            ],
            [
              h.input([h.Id("draft-title"), ...draft.field("title")]),
              h.select(
                [h.Id("draft-prio"), ...draft.select("priority")],
                [h.option([h.Value("low")], ["Low"]), h.option([h.Value("high")], ["High"])],
              ),
              h.span([h.Id("draft-err")], [h.text(() => draft.error("title") ?? "")]),
            ],
          ),
        ]);
      },
    );

    const routerDef = defineRouter({
      routes: [
        defineRoute({ id: "list", path: "/", surface: ListSurface }),
        defineRoute({ id: "detail", path: "/issues/:id", surface: ListSurface }),
      ],
    });
    // routerDef.views automatically unwraps derived views into deduplicated base ViewDefs!
    expect(routerDef.views.map((v) => v.name).sort()).toEqual(["dIssues", "dProjects", "dStats"]);

    const harness = createMemoryHarness({
      views: routerDef.views,
      tables: db,
      localTables: db.localTables,
      initialData: {
        projects: [{ id: "p1", name: "Core" }],
        issues: [
          { id: "i1", projectId: "p1", title: "Alpha bug", priority: "low" },
          { id: "i2", projectId: "p1", title: "Beta feat", priority: "high" },
        ],
      },
    });

    // Offline transport + declarative persist/broadcast on db.createClient
    const store = new Map<string, string>([["test:prefs", JSON.stringify([{ id: "singleton", mode: "light" }])]]);
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const hubs = new Map<string, Set<MockBC>>();
    class MockBC implements BroadcastChannelLike {
      readonly ls = new Set<(e: { data: unknown }) => void>();
      constructor(public readonly name: string) {
        let s = hubs.get(name);
        if (!s) hubs.set(name, (s = new Set()));
        s.add(this);
      }
      postMessage(data: unknown) {
        for (const p of [...(hubs.get(this.name) ?? [])]) {
          if (p !== this) queueMicrotask(() => p.ls.forEach((l) => l({ data: structuredClone(data) })));
        }
      }
      addEventListener(_t: "message", fn: (e: { data: unknown }) => void) { this.ls.add(fn); }
      removeEventListener(_t: "message", fn: (e: { data: unknown }) => void) { this.ls.delete(fn); }
      close() { hubs.get(this.name)?.delete(this); }
    }

    const offline = createOfflineTransport(harness.transport.client);
    const clientA = db.createClient({
      transport: offline,
      views: routerDef.views,
      persist: storage,
      broadcast: { channelName: "bc-traits", channelCtor: MockBC, tabId: "A" },
    });
    const clientB = db.createClient({
      transport: { send() {}, onMessage: () => () => {} },
      views: routerDef.views,
      persist: false,
      broadcast: { channelName: "bc-traits", channelCtor: MockBC, tabId: "B" },
    });

    // Declarative persist hydrated prefs from storage synchronously
    expect(clientA.db.prefs().mode).toBe("light");

    // Declarative broadcast mirrors `filters` (broadcast: true) but NOT `modal` (tab-local!)
    clientA.db.filters.set({ search: "Alpha" });
    clientA.db.modal.set({ open: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(clientB.db.filters().search).toBe("Alpha");
    expect(clientB.db.modal().open).toBe(false);
    clientA.db.filters.set({ search: "" });

    // Mount declarative routerOutlet + reactive routerLink(activeIds) + client.status()
    const router = routerDef.createClientRouter(clientA, { adapter: createMemoryUrlAdapter("/") });
    const handle = mount(root, () => {
      const outlet = routerOutlet(router);
      return h.div([
        h.span([h.Id("online")], [h.text(() => String(clientA.status().online))]),
        h.span([h.Id("queued")], [h.text(() => clientA.status().queuedMutations)]),
        h.a([h.Id("nav-link"), ...routerLink(router, "list", undefined, undefined, { activeClass: "active", activeIds: ["list", "detail"] })], ["Issues"]),
        outlet.el,
      ]);
    });
    await harness.flush();

    expect(root.querySelector("#proj-list")!.textContent).toBe("Core:2");
    expect(root.querySelector("#unfiltered-cnt")!.textContent).toBe("2");
    expect(root.querySelector("#filtered-cnt")!.textContent).toBe("2");
    expect(root.querySelector("#nav-link")!.classList.contains("active")).toBe(true);

    // Client-side derived filter updates with 0 extra server subscribes!
    const subsBefore = harness.server.stats().subscribeCount;
    clientA.db.filters.set({ search: "Alpha" });
    expect(root.querySelector("#unfiltered-cnt")!.textContent).toBe("2");
    expect(root.querySelector("#filtered-cnt")!.textContent).toBe("1");
    expect(harness.server.stats().subscribeCount).toBe(subsBefore);

    // routerLink stays active on `"detail"` via `activeIds`
    router.navigate("detail", { id: "i1" });
    expect(root.querySelector("#nav-link")!.classList.contains("active")).toBe(true);

    // createDraft validates against table schema & shows inline error, then commits & resets!
    const titleEl = root.querySelector("#draft-title") as HTMLInputElement;
    titleEl.value = "ab";
    titleEl.dispatchEvent(new Event("input", { bubbles: true }));
    (root.querySelector("#draft-form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(root.querySelector("#draft-err")!.textContent).toBe("Min 3 chars");

    // Offline status flows reactively into client.status()!
    offline.setOnline(false);
    expect(root.querySelector("#online")!.textContent).toBe("false");
    titleEl.value = "Gamma queued";
    titleEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(root.querySelector("#draft-err")!.textContent).toBe("");
    (root.querySelector("#draft-form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(root.querySelector("#queued")!.textContent).toBe("1");
    expect(clientA.db.draftSingleton().title).toBe("");

    offline.setOnline(true);
    await harness.flush();
    expect(root.querySelector("#online")!.textContent).toBe("true");
    expect(root.querySelector("#queued")!.textContent).toBe("0");

    handle.unmount();
    router.dispose();
    clientA.dispose();
    clientB.dispose();
    offline.close();
    expect(activeKeyedListCount()).toBe(0);
    await harness.dispose();
  });

  it("supports effect(), unwrapped stream readers, validated tx.patch/draft.insert, defineDerivedValue, router-owned params, and DevTools visibility", async () => {
    interface Task {
      readonly id: string;
      readonly projectId: string;
      readonly title: string;
      readonly points: number;
    }
    const tasks = table<Task>("tasks", {
      validate: (row) =>
        row.title.trim().length >= 3 ? true : [{ path: "title", message: "Title min 3 chars" }],
    });
    const prefs = localSingleton("prefs", { theme: "dark" as "dark" | "light" }, {
      persist: "test:prefs",
      broadcast: true,
    });
    const formState = localSingleton("taskForm", { title: "" });

    // Router-owned params (no explicit `routeTable` needed!)
    const allTasksView = defineView({
      name: "allTasks",
      tables: { tasks },
      query: (q, t) => q.from({ tasks: t.tasks }).orderBy(({ tasks: x }) => x.id),
    });

    const filteredTasksView = defineDerivedView({
      name: "filteredTasks",
      from: allTasksView,
      filter: (row) => row.points > 0,
    });

    const totalPointsValue = defineDerivedValue({
      name: "totalPoints",
      from: { tasks: allTasksView },
      compute: ({ tasks: list }) => list.reduce((sum, item) => sum + item.points, 0),
    });

    const PageSurface = defineSurface(
      {
        views: { tasks: filteredTasksView },
        values: { totalPoints: totalPointsValue },
        writes: { tasks },
        state: { prefs, formState },
      },
      (req) => {
        const tx = createTxState();
        const draft = createDraft(req.state.formState);

        return h.div([h.Id("page")], [
          h.span([h.Id("total-pts")], [h.text(req.values.totalPoints)]),
          h.span([h.Id("first-title")], [h.text(() => req.views.tasks.first()?.title ?? "none")]),
          h.span([h.Id("val-count")], [h.text(() => String(req.views.tasks.values().length))]),
          h.span([h.Id("patch-err")], [h.text(() => tx.fieldError("title") ?? "")]),
          h.span([h.Id("insert-err")], [h.text(() => draft.error("title") ?? "")]),
          h.button([
            h.Id("bad-patch"),
            h.OnClick(() => {
              const first = req.views.tasks.first();
              if (first) tx.patch(req.writes.tasks, first, { title: "no" });
            }),
          ], ["BadPatch"]),
          h.button([
            h.Id("good-patch"),
            h.OnClick(() => {
              const first = req.views.tasks.first();
              if (first) tx.patch(req.writes.tasks, first, { title: "Alpha Updated" });
            }),
          ], ["GoodPatch"]),
          h.button([
            h.Id("bad-insert"),
            h.OnClick(() => {
              draft.insert(req.writes.tasks, { id: "t3", projectId: "p1", title: "x", points: 4 });
            }),
          ], ["BadInsert"]),
          h.button([
            h.Id("good-insert"),
            h.OnClick(() => {
              draft.insert(
                req.writes.tasks,
                { id: "t3", projectId: "p1", title: "Gamma Task", points: 4 },
                { reset: { title: "" } },
              );
            }),
          ], ["GoodInsert"]),
        ]);
      },
    );

    const routerDef = defineRouter({
      routes: [
        defineRoute({
          id: "home",
          path: "/",
          query: { q: urlParam.string("") },
          surface: PageSurface,
        }),
        defineRoute({
          id: "project",
          path: "/projects/:projectId",
          query: { q: urlParam.string("") },
          surface: PageSurface,
        }),
      ] as const,
      defaultParams: { projectId: "p-default" },
    });

    const db = createDb({ tasks, prefs, formState });
    const harness = createMemoryHarness({
      tables: db,
      localTables: db.localTables,
      views: routerDef.views,
      initialData: {
        tasks: [
          { id: "t1", projectId: "p1", title: "Alpha", points: 3 },
          { id: "t2", projectId: "p1", title: "Beta", points: 5 },
        ],
      },
    });

    // Surface SSR dehydrate automatically includes DerivedValueDef base views
    const ssrSnap = PageSurface.dehydrate(harness.server);
    expect(ssrSnap.tables.tasks?.length).toBe(2);

    const offline = createOfflineTransport(harness.transport.client);
    const client = db.createClient({
      transport: offline,
      views: routerDef.views,
      persist: false,
    });
    const adapter = createMemoryUrlAdapter("/");
    const router = routerDef.createClientRouter(client, { adapter });

    // Standalone auto-tracked `effect()` with cleanup
    const observedThemes: string[] = [];
    const cleanups: string[] = [];
    const stopEffect = effect(() => {
      const mode = client.db.prefs().theme;
      observedThemes.push(mode);
      return () => cleanups.push(mode);
    });
    expect(observedThemes).toEqual(["dark"]);
    client.db.prefs.set({ theme: "light" });
    expect(observedThemes).toEqual(["dark", "light"]);
    expect(cleanups).toEqual(["dark"]);
    stopEffect();
    expect(cleanups).toEqual(["dark", "light"]);

    // Router-owned params + query reactive tracking
    const root = document.createElement("div");
    document.body.appendChild(root);
    const appHandle = mount(root, () => {
      const outlet = routerOutlet(router);
      return h.div([], [
        h.span([h.Id("param-pid")], [h.text(() => router.params().projectId ?? "")]),
        h.span([h.Id("query-q")], [h.text(() => String(router.query().q ?? ""))]),
        outlet.el,
      ]);
    });
    await harness.flush();

    expect(root.querySelector("#param-pid")!.textContent).toBe("p-default");
    expect(root.querySelector("#total-pts")!.textContent).toBe("8");
    expect(root.querySelector("#first-title")!.textContent).toBe("Alpha");
    expect(root.querySelector("#val-count")!.textContent).toBe("2");
    // Only 1 server cut even though both filteredTasksView & totalPointsValue mount allTasksView!
    expect(harness.server.stats().activeCuts).toBe(1);

    // Navigate -> router.params() & router.query() update reactively
    router.navigate("project", { projectId: "p-99" }, { q: "urgent" });
    expect(root.querySelector("#param-pid")!.textContent).toBe("p-99");
    expect(root.querySelector("#query-q")!.textContent).toBe("urgent");

    // Validated tx.patch & draft.insert
    (root.querySelector("#bad-patch") as HTMLButtonElement).click();
    expect(root.querySelector("#patch-err")!.textContent).toBe("Title min 3 chars");
    expect(root.querySelector("#first-title")!.textContent).toBe("Alpha");

    (root.querySelector("#good-patch") as HTMLButtonElement).click();
    await harness.flush();
    expect(root.querySelector("#patch-err")!.textContent).toBe("");
    expect(root.querySelector("#first-title")!.textContent).toBe("Alpha Updated");

    (root.querySelector("#bad-insert") as HTMLButtonElement).click();
    expect(root.querySelector("#insert-err")!.textContent).toBe("Title min 3 chars");
    expect(root.querySelector("#total-pts")!.textContent).toBe("8");

    (root.querySelector("#good-insert") as HTMLButtonElement).click();
    await harness.flush();
    expect(root.querySelector("#insert-err")!.textContent).toBe("");
    expect(root.querySelector("#total-pts")!.textContent).toBe("12");
    expect(root.querySelector("#val-count")!.textContent).toBe("3");

    // DevTools inspection + overlay visibility for derived views, status, and local table traits
    const snap = client.inspect();
    expect(snap.status.online).toBe(true);
    expect(snap.derivedViews.map((d) => `${d.name}:${d.kind}`).sort()).toEqual([
      "filteredTasks:view",
      "totalPoints:value",
    ]);
    const prefsDetail = snap.localTableDetails.find((t) => t.name === "prefs");
    expect(prefsDetail).toMatchObject({
      persist: "test:prefs",
      broadcast: true,
      singleton: true,
    });

    const devTarget = document.createElement("div");
    document.body.appendChild(devTarget);
    const devtools = mountDevtools(client, { target: devTarget, initiallyOpen: true });
    expect(devTarget.querySelector('[data-uivm-derived="filteredTasks"]')?.textContent).toContain("Computed list");
    expect(devTarget.querySelector('[data-uivm-derived="totalPoints"]')?.textContent).toContain("Computed value");

    // Switch to State tab & verify status + plain-English local table traits
    (devTarget.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    expect(devTarget.querySelector('[data-uivm-devtools-status="online"]')?.textContent).toContain("Online");
    expect(devTarget.querySelector('[data-uivm-local-table="prefs"]')?.textContent).toContain("Saved locally (test:prefs)");
    expect(devTarget.querySelector('[data-uivm-local-table="prefs"]')?.textContent).toContain("Shared across tabs");

    offline.setOnline(false);
    await Promise.resolve();
    expect(devTarget.querySelector('[data-uivm-devtools-status="offline"]')?.textContent).toContain("Offline");

    devtools.unmount();
    appHandle.unmount();
    router.dispose();
    client.dispose();
    offline.close();
    expect(activeKeyedListCount()).toBe(0);
    await harness.dispose();
  });
});
