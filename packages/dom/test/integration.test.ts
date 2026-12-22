import { beforeEach, describe, expect, it } from "vitest";
import { AsyncResult, type Entry, type LiveStream } from "@doeixd/uivm-core";
import { untrack, type Accessor } from "solid-js";
import {
  createMemoryHarness,
  defineView,
  eq,
  include,
  localTable,
  table,
} from "@doeixd/uivm-planner";
import { activeKeyedListCount, h, mount } from "../src/index.js";

interface TodoRow {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}
interface CommentRow {
  id: string;
  todoId: string;
  body: string;
}
interface RouteRow {
  id: string;
  projectId: string;
}
interface DraftRow {
  id: string;
  title: string;
}

const todos = table<TodoRow>("todos", { key: "id" });
const comments = table<CommentRow>("comments", { key: "id" });
const route = localTable<RouteRow>("route", { key: "id" });
const draft = localTable<DraftRow>("draft", { key: "id" });

const todosWithComments = defineView({
  name: "todosWithComments",
  tables: { todos, comments },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .select(({ todos: todo }) => ({
        id: todo.id,
        title: todo.title,
        done: todo.done,
        comments: include(
          q
            .from({ comments: t.comments })
            .where(({ comments: comment }) => eq(comment.todoId, todo.id))
            .select(({ comments: comment }) => ({ id: comment.id, body: comment.body }))
            .orderBy(({ comments: comment }) => comment.id),
        ),
      }))
      .orderBy(({ todos: todo }) => todo.id),
});

const visibleTodos = defineView({
  name: "visibleTodos",
  tables: { todos },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .where(({ todos: todo }) => eq(todo.done, false))
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title, done: todo.done })),
});

const pagedTodos = defineView({
  name: "pagedTodos",
  tables: { todos, route },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
        eq(todo.projectId, r.projectId),
      )
      .select(({ todos: todo }) => ({ id: todo.id, title: todo.title }))
      .orderBy(({ todos: todo }) => todo.id),
});

const draftTodos = defineView({
  name: "draftTodos",
  tables: { todos, route, draft },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
        eq(todo.projectId, r.projectId),
      )
      .innerJoin({ draft: t.draft }, ({ todos: todo, draft: d }) => eq(todo.id, d.id))
      .select(({ todos: todo, draft: d }) => ({ id: todo.id, title: d.title })),
});

interface CommentViewRow {
  readonly id: string;
  readonly body: string;
}
interface TodoViewRow {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
  readonly comments: LiveStream<CommentViewRow>;
}

function renderTodoRow(
  entry: Accessor<Entry<TodoViewRow, unknown>>,
  key: string,
  onToggle: (id: string) => void,
) {
  const done = (): boolean => {
    const current = entry();
    return AsyncResult.isSuccess(current) ? current.value.done : false;
  };
  return h.li(
    [h.DataKey(key), h.Class(() => ({ row: true, done: done() }))],
    [
      h.matchEntry(entry, {
        onSuccess: (value, entryAccessor) => [
          h.button(
            [h.Type("button"), h.Class("toggle"), h.OnClick(() => onToggle(key))],
            [h.text(() => value().title)],
          ),
          h.small(
            [h.Class("state")],
            [h.text(() => (entryAccessor().waiting ? "saving…" : "saved"))],
          ),
          h.keyedList(untrack(() => value().comments), {
            tag: "ul",
            attrs: h.Class("comments"),
            render: (commentEntry) =>
              h.li(
                [],
                [
                  h.matchEntry(commentEntry, {
                    onSuccess: (commentValue) => h.text(() => commentValue().body),
                    onInitial: () => "…",
                    onFailure: () => "!",
                  }),
                ],
              ),
          }),
        ],
        onInitial: () => "…",
        onFailure: () => "!",
      }),
    ],
  );
}

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("integration NFR-1, NFR-2, NFR-3", () => {
  it("50 rows × 10 comments: 1 subscription, 0 sibling renders, bounded cleanup", async () => {
    const initialTodos = Array.from({ length: 50 }, (_, i) => ({
      id: `t${String(i).padStart(2, "0")}`,
      projectId: "p1",
      title: `Todo ${i}`,
      done: false,
    }));
    const initialComments = initialTodos.flatMap((t) =>
      Array.from({ length: 10 }, (_, j) => ({
        id: `${t.id}-c${j}`,
        todoId: t.id,
        body: `Comment ${j} on ${t.id}`,
      })),
    );
    const harness = createMemoryHarness({
      views: [todosWithComments],
      tables: [todos, comments],
      initialData: { todos: initialTodos, comments: initialComments },
    });
    const mounted = harness.client.mount(todosWithComments);
    await harness.flush();

    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(mounted.rows.keys().length).toBe(50);
    expect(mounted.stats().nestedStreams).toBe(50);
    expect(mounted.stats().nestedEntries).toBe(500);
    expect(mounted.stats().mirrorRows).toBe(50);

    const renderCounts = new Map<string, number>();
    const handle = mount(root, () =>
      h.keyedList(mounted.rows, {
        tag: "ul",
        attrs: h.Class("todo-list"),
        render: (entry, key) => {
          renderCounts.set(key, (renderCounts.get(key) ?? 0) + 1);
          return renderTodoRow(entry, key, (id) => {
            harness.client.tx.update(todos, id, (row) => ({ ...row, done: !row.done }));
          });
        },
      }),
    );
    expect(root.querySelectorAll(".todo-list > li").length).toBe(50);
    expect(root.querySelectorAll(".comments > li").length).toBe(500);
    expect(handle.stats()).toEqual({ lists: 51, slots: 550 });
    expect(activeKeyedListCount()).toBe(51);
    expect(renderCounts.size).toBe(50);
    expect([...renderCounts.values()].every((n) => n === 1)).toBe(true);

    const button = root.querySelector('[data-key="t07"] .toggle') as HTMLButtonElement;
    // Spy on mounted.rows.keys() to verify DOM keyedList skips O(n) key-list reconciliation on in-place updates!
    let keysCalls = 0;
    const origKeys = mounted.rows.keys.bind(mounted.rows);
    (mounted.rows as any).keys = () => {
      keysCalls++;
      return origKeys();
    };
    button.dispatchEvent(new Event("click", { bubbles: true }));

    const optimistic = mounted.rows.get("t07")!;
    expect(AsyncResult.isSuccess(optimistic) && optimistic.waiting).toBe(true);
    expect(renderCounts.get("t07")).toBe(1);
    expect(renderCounts.size).toBe(50);
    const domRow = root.querySelector('[data-key="t07"]')!;
    expect(domRow.classList.contains("done")).toBe(true);
    expect(domRow.querySelector(".state")!.textContent).toBe("saving…");

    await harness.flush();
    const confirmed = mounted.rows.get("t07")!;
    expect(AsyncResult.isSuccess(confirmed) && confirmed.waiting).toBe(false);
    expect(renderCounts.get("t07")).toBe(1);
    expect(renderCounts.size).toBe(50);
    expect(keysCalls).toBe(0);
    expect(domRow.querySelector(".state")!.textContent).toBe("saved");
    expect(root.querySelectorAll('[data-key="t00"] .comments > li').length).toBe(10);

    const nestedBefore = mounted.stats().nestedStreams;
    harness.server.delete(todos, "t05");
    await harness.flush();
    expect(root.querySelector('[data-key="t05"]')).toBeNull();
    expect(mounted.stats().nestedStreams).toBe(nestedBefore - 1);
    expect(mounted.stats().nestedEntries).toBe(490);
    expect(() => mounted.rows.get("t05")).not.toThrow();

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
    expect(handle.stats()).toEqual({ lists: 0, slots: 0 });
    mounted.dispose();
    await harness.flush();
    expect(mounted.stats()).toMatchObject({
      active: false,
      entries: 0,
      visible: 0,
      nestedStreams: 0,
      nestedEntries: 0,
      mirrorRows: 0,
      resultRows: 0,
    });
    expect(harness.server.stats().activeCuts).toBe(0);
    await harness.dispose();
  });

  it("filtering to 0 rows returns arrangement entries and DOM slot map to 0", async () => {
    const harness = createMemoryHarness({
      views: [visibleTodos],
      tables: [todos],
      initialData: {
        todos: [
          { id: "a", projectId: "p", title: "A", done: false },
          { id: "b", projectId: "p", title: "B", done: false },
        ],
      },
    });
    const mounted = harness.client.mount(visibleTodos);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["a", "b"]);

    const handle = mount(root, () =>
      h.keyedList(mounted.rows, {
        tag: "ul",
        render: (entry, key) =>
          h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (value) => h.text(() => value().title),
                onInitial: () => "?",
                onFailure: () => "!",
              }),
            ],
          ),
      }),
    );
    expect(handle.stats()).toEqual({ lists: 1, slots: 2 });

    harness.client.tx.update(todos, "a", (row) => ({ ...row, done: true }));
    harness.client.tx.update(todos, "b", (row) => ({ ...row, done: true }));
    await harness.flush();
    expect(mounted.rows.keys()).toEqual([]);
    expect(mounted.stats().entries).toBe(0);
    expect(mounted.stats().visible).toBe(0);
    expect(mounted.stats().mirrorRows).toBe(0);
    expect(mounted.stats().resultRows).toBe(0);
    expect(handle.stats()).toEqual({ lists: 1, slots: 0 });
    expect(root.querySelectorAll("li").length).toBe(0);

    handle.unmount();
    mounted.dispose();
    await harness.dispose();
  });

  it("local tables drive cut params; local tx commits synchronously (FR-5, FR-6, FR-9)", async () => {
    const harness = createMemoryHarness({
      views: [pagedTodos, draftTodos],
      tables: [todos, route, draft],
      initialData: {
        todos: [
          { id: "a1", projectId: "p1", title: "A1", done: false },
          { id: "b1", projectId: "p2", title: "B1", done: false },
        ],
      },
      localData: { route: [{ id: "r", projectId: "p1" }], draft: [] },
      localTables: [route, draft],
    });
    const mounted = harness.client.mount(pagedTodos);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["a1"]);

    const routeCollection = harness.client.localTable(route)!;
    harness.client.tx.update(route, "r", (row) => ({ ...row, projectId: "p2" }));
    expect(routeCollection.get("r")?.projectId).toBe("p2");
    const waiting = mounted.rows.get("a1")!;
    expect(waiting.waiting).toBe(true);
    expect(mounted.rows.keys()).toEqual(["a1"]);
    await harness.flush();
    expect(mounted.rows.keys()).toEqual(["b1"]);
    const b1 = mounted.rows.get("b1")!;
    expect(b1.waiting).toBe(false);

    const draftMounted = harness.client.mount(draftTodos);
    await harness.flush();
    expect(draftMounted.rows.keys()).toEqual([]);
    harness.client.tx.insert(draft, { id: "b1", title: "Draft title" });
    expect(harness.client.localTable(draft)!.get("b1")?.title).toBe("Draft title");
    await harness.flush();
    const drafted = draftMounted.rows.get("b1")!;
    expect(AsyncResult.isSuccess(drafted) && drafted.value.title).toBe("Draft title");

    draftMounted.dispose();
    mounted.dispose();
    await harness.dispose();
  });
});
