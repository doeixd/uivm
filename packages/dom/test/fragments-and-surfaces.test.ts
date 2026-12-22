import { beforeEach, describe, expect, it } from "vitest";
import { untrack, type Accessor } from "solid-js";
import { AsyncResult, type Entry } from "@doeixd/uivm-core";
import {
  createMemoryHarness,
  defineSurface,
  defineView,
  eq,
  fragment,
  hydrateClient,
  includeFragment,
  localSingleton,
  mergeRequirements,
  service,
  table,
  withRequirements,
  type FragmentRow,
} from "@doeixd/uivm-planner";
import { activeKeyedListCount, flush, h, mountSurface } from "../src/index.js";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
  priority: number;
}

interface Comment {
  id: string;
  todoId: string;
  body: string;
}

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("Co-located fragments (fragment & includeFragment)", () => {
  it("composes nested fragments into one server cut, supports extend/merge/mask, and enforces column types", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });

    // Co-located child fragment
    const CommentItemFragment = fragment(comments, {
      id: true,
      body: true,
    });

    // Co-located parent fragment composing CommentItemFragment upward
    const TodoRowFragment = fragment(todos, {
      id: true,
      title: true,
      done: true,
      comments: includeFragment(CommentItemFragment, {
        on: (todo, comment) => eq(comment.todoId, todo.id),
        orderBy: (comment) => comment.id,
      }),
    });

    // Extend & merge fragments
    const PriorityFragment = fragment(todos, { priority: true });
    const DetailedTodoFragment = TodoRowFragment.merge(PriorityFragment);
    const ExtendedTodoFragment = TodoRowFragment.extend({ priority: true });

    expect(Object.keys(DetailedTodoFragment.tables).sort()).toEqual(["comments", "todos"]);
    expect(Object.keys(ExtendedTodoFragment.spec).sort()).toEqual([
      "comments",
      "done",
      "id",
      "priority",
      "title",
    ]);

    // Compile-time safety check: typos in column names are rejected
    if (false as boolean) {
      fragment(todos, {
        id: true,
        // @ts-expect-error "nonExistent" is not a column on Todo
        nonExistent: true,
      });
    }

    // Plug fragment straight into defineView's `.select()` — single multiplexed cut!
    const projectTodos = defineView({
      name: "fragmentTodos",
      tables: { ...DetailedTodoFragment.tables, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) =>
            eq(td.projectId, r.projectId),
          )
          .select(({ todos: td }) => DetailedTodoFragment.select(q, td, t))
          .orderBy(({ todos: td }) => td.id),
    });

    const harness = createMemoryHarness({
      views: [projectTodos],
      tables: [todos, comments],
      localTables: [route],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Fragment task", done: false, priority: 3 },
          { id: "t2", projectId: "p2", title: "Other project", done: false, priority: 1 },
        ],
        comments: [
          { id: "c1", todoId: "t1", body: "Nested fragment works!" },
          { id: "c2", todoId: "t2", body: "Not in p1" },
        ],
      },
    });

    const mounted = harness.client.mount(projectTodos);
    await harness.flush();

    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(mounted.rows.keys()).toEqual(["t1"]);

    const entry = mounted.rows.get("t1")!;
    expect(AsyncResult.isSuccess(entry)).toBe(true);
    if (AsyncResult.isSuccess(entry)) {
      // Exact inferred types: title: string, priority: number, comments: LiveStream<{ id; body }>
      const priority: number = entry.value.priority;
      expect(priority).toBe(3);
      expect(entry.value.comments.keys()).toEqual(["c1"]);
      const c1 = entry.value.comments.get("c1")!;
      expect(AsyncResult.isSuccess(c1) && c1.value.body).toBe("Nested fragment works!");

      // Data masking narrows DetailedTodoFragment -> TodoRowFragment (hiding `priority`)
      const masked: FragmentRow<typeof TodoRowFragment> = TodoRowFragment.mask(entry.value, {
        strict: true,
      });
      expect("priority" in masked).toBe(false);
      expect(masked.title).toBe("Fragment task");
    }

    mounted.dispose();
    await harness.dispose();
  });
});

describe("Thin requirement & surface layer (defineSurface / withRequirements / mountSurface)", () => {
  it("composes requirements upward, supports preload + SSR dehydrate + services + mountSurface, and cleans up with 0 leaks", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const comments = table<Comment>("comments", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });

    const CommentFrag = fragment(comments, { id: true, body: true });
    const TodoFrag = fragment(todos, {
      id: true,
      title: true,
      done: true,
      comments: includeFragment(CommentFrag, {
        on: (t, c) => eq(c.todoId, t.id),
        orderBy: (c) => c.id,
      }),
    });

    const projectTodos = defineView({
      name: "surfaceTodos",
      tables: { todos, comments, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ route: t.route }, ({ todos: td, route: r }) =>
            eq(td.projectId, r.projectId),
          )
          .select(({ todos: td }) => TodoFrag.select(q, td, t))
          .orderBy(({ todos: td }) => td.id),
    });

    interface AnalyticsService {
      track(event: string): void;
    }
    const Analytics = service<AnalyticsService>("Analytics");

    // Child component declares only what IT needs (writes.todos + services.analytics)
    const TodoRow = withRequirements(
      {
        writes: { todos },
        services: { analytics: Analytics },
      },
      (
        req,
        props: {
          entry: Accessor<Entry<FragmentRow<typeof TodoFrag>, unknown>>;
          id: string;
        },
      ) =>
        h.li([h.DataKey(props.id)], [
          h.matchEntry(props.entry, {
            onSuccess: (todo) => [
              h.input([
                h.bindCheckbox(
                  () => todo().done,
                  (done) => {
                    req.services.analytics.track(`toggle:${props.id}:${done}`);
                    req.writes.todos.patch(props.id, { done });
                  },
                ),
              ]),
              h.span([h.Class("title")], [h.text(() => todo().title)]),
              h.list(untrack(() => todo().comments), {
                tag: "ul",
                attrs: h.Class("comments"),
                render: (cEntry) =>
                  h.li([], [
                    h.matchEntry(cEntry, {
                      onSuccess: (c) => h.text(() => c().body),
                    }),
                  ]),
              }),
            ],
          }),
        ]),
    );

    // Parent screen merges child requirements upward + adds its own view & route state
    const ProjectScreen = defineSurface(
      mergeRequirements(TodoRow.requires, {
        views: { todos: projectTodos },
        state: { route },
      }),
      (req) =>
        h.div([h.Class("screen")], [
          h.button(
            [
              h.Type("button"),
              h.Class("switch-p2"),
              h.OnClick(() => req.state.route.set({ projectId: "p2" })),
            ],
            ["Switch to P2"],
          ),
          h.list(req.views.todos, {
            tag: "ul",
            attrs: h.Class("todo-list"),
            empty: () => h.li([h.Class("empty")], ["Empty"]),
            render: (entry, id) => TodoRow.render(req, { entry, id }),
          }),
        ]),
    );

    // Compile-time check: missing required service/write is a type error
    if (false as boolean) {
      // @ts-expect-error ProjectScreen requires `services.analytics`
      ProjectScreen.resolve(null as any, {});
    }

    const harness = createMemoryHarness({
      views: [projectTodos],
      tables: [todos, comments],
      localTables: [route],
      initialData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Surface Task 1", done: false, priority: 1 },
          { id: "t2", projectId: "p2", title: "Surface Task 2", done: false, priority: 2 },
        ],
        comments: [{ id: "c1", todoId: "t1", body: "Hello from fragment" }],
      },
    });

    // 1. SSR dehydrate across all views declared by ProjectScreen + hydrate client
    const ssrSnap = ProjectScreen.dehydrate(harness.server, {
      todos: { "route.projectId": ["p1"] },
    });
    expect(ssrSnap.tables.todos?.map((r) => r.id)).toEqual(["t1"]);
    expect(ssrSnap.tables.comments?.map((r) => r.id)).toEqual(["c1"]);
    hydrateClient(harness.client, ssrSnap);

    // 2. Link-intent preload warms all declared views -> adopted with 1 server subscription!
    const cancelPreload = ProjectScreen.preload(harness.client);
    await harness.flush();
    expect(harness.server.stats().subscribeCount).toBe(1);

    // 3. Mount screen with custom Analytics service
    const tracked: string[] = [];
    const handle = mountSurface(root, ProjectScreen, harness.client, {
      services: {
        analytics: { track: (ev) => tracked.push(ev) },
      },
    });
    cancelPreload();
    await harness.flush();

    // Still 1 subscription because preload was adopted!
    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(root.querySelector('[data-key="t1"] .title')!.textContent).toBe("Surface Task 1");
    expect(root.querySelector('[data-key="t1"] .comments li')!.textContent).toBe(
      "Hello from fragment",
    );

    // Toggle checkbox -> triggers analytics service + optimistic patch + server confirm
    const cb = root.querySelector('[data-key="t1"] input[type="checkbox"]') as HTMLInputElement;
    cb.checked = true;
    cb.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    await harness.flush();
    expect(tracked).toEqual(["toggle:t1:true"]);
    const t1Entry = handle.req.views.todos.rows.get("t1")!;
    expect(AsyncResult.isSuccess(t1Entry) && t1Entry.value.done).toBe(true);

    // Switch project via req.state.route
    (root.querySelector(".switch-p2") as HTMLButtonElement).click();
    await harness.flush();
    expect(root.querySelector('[data-key="t2"] .title')!.textContent).toBe("Surface Task 2");

    // Unmount disposes BOTH DOM lists AND all mounted views on the server!
    handle.unmount();
    await harness.flush();
    expect(activeKeyedListCount()).toBe(0);
    expect(harness.client.activeCuts()).toBe(0);
    expect(harness.server.stats().activeCuts).toBe(0);

    await harness.dispose();
  });
});
