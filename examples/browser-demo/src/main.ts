import { AsyncResult, Cause, Option, isIvmAuthError } from "@doeixd/uivm/core";
import {
  createDb,
  createInMemoryTransport,
  defineView,
  eq,
  include,
  localSingleton,
  table,
  type Transport,
} from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";
import {
  activeKeyedListCount,
  h,
  mount,
  untrack,
  useStream,
  useValue,
} from "@doeixd/uivm/dom";
import { mountDevtools } from "@doeixd/uivm/devtools";

interface Todo {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}
interface Comment {
  id: string;
  todoId: string;
  body: string;
}

const route = localSingleton("route", { projectId: "alpha" });
const demo = localSingleton("demo", {
  draftTitle: "",
  latencyMs: 350,
  blockDeletes: false,
  totalRenders: 0,
});

const todos = table<Todo>("todos", {
  key: "id",
  validate: (row) => row.title.trim().length > 0 && !row.title.toUpperCase().includes("BAD"),
  authorize: ({ op }) => !(client?.db.demo.get().blockDeletes && op === "delete"),
});
const comments = table<Comment>("comments", { key: "id" });

const db = createDb({ todos, comments, route, demo });

const projectTodos = defineView({
  name: "projectTodos",
  tables: { todos, comments, route },
  query: (q, t) =>
    q
      .from({ todos: t.todos })
      .innerJoin({ route: t.route }, ({ todos: todo, route: r }) =>
        eq(todo.projectId, r.projectId),
      )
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
      .orderBy(({ todos: todo }) => todo.id)
      .limit(50),
});

// Wrap in-memory transport with a configurable network delay so optimistic
// `waiting: true` states and FR-6 route transitions are visibly observable!
function withLatency(base: Transport): Transport {
  return {
    send(message) {
      const ms = client?.db.demo.get().latencyMs ?? 350;
      if (ms <= 0) {
        base.send(message);
        return;
      }
      setTimeout(() => base.send(message), ms);
    },
    onMessage: (listener) => base.onMessage(listener),
  };
}

const rawTransport = createInMemoryTransport();
const initialTodos: Todo[] = [
  ...Array.from({ length: 12 }, (_, i) => ({
    id: `a-${String(i + 1).padStart(2, "0")}`,
    projectId: "alpha",
    title: `Alpha Task #${i + 1}`,
    done: i % 3 === 0,
  })),
  ...Array.from({ length: 8 }, (_, i) => ({
    id: `b-${String(i + 1).padStart(2, "0")}`,
    projectId: "beta",
    title: `Beta Task #${i + 1}`,
    done: false,
  })),
];
const initialComments: Comment[] = initialTodos.flatMap((t) => [
  { id: `${t.id}-c1`, todoId: t.id, body: `Nested comment 1 on ${t.id}` },
  { id: `${t.id}-c2`, todoId: t.id, body: `Nested comment 2 on ${t.id}` },
]);

const server = createServer({
  transport: withLatency(rawTransport.server),
  views: [projectTodos],
  tables: db,
  initialData: { todos: initialTodos, comments: initialComments },
});

const client = db.createClient({
  transport: withLatency(rawTransport.client),
  views: [projectTodos],
});

const mounted = client.mount(projectTodos);

let nextId = 100;

mount("#app", () => {
  const routeState = useValue(client.db.route);
  const demoState = useValue(client.db.demo);
  const todoStream = useStream(mounted);

  const switchProject = (projectId: string) => {
    client.db.route.set({ projectId });
  };

  const addTodo = () => {
    const title = client.db.demo.get().draftTitle.trim();
    if (!title) return;
    const projectId = client.db.route.get().projectId;
    const id = `${projectId.slice(0, 1)}-${++nextId}`;
    client.db.todos.insert({
      id,
      projectId,
      title,
      done: false,
    });
    client.db.demo.set({ draftTitle: "" });
  };

  return h.div([h.Class("shell")], [
    h.header([], [
      h.h1([], ["@doeixd/uivm — Live Interactive Demo"]),
      h.p([], [
        "Single TanStack DB IVM query split across server & browser + SolidJS 2.0 fine-grained DOM. Toggle any row and watch its render count stay at #1.",
      ]),
    ]),

    h.div([h.Class("panel")], [
      h.div([h.Class("tabs")], [
        h.button(
          [
            h.Type("button"),
            h.Class(() => ({ active: routeState().projectId === "alpha" })),
            h.OnClick(() => switchProject("alpha")),
          ],
          ["Project Alpha (12)"],
        ),
        h.button(
          [
            h.Type("button"),
            h.Class(() => ({ active: routeState().projectId === "beta" })),
            h.OnClick(() => switchProject("beta")),
          ],
          ["Project Beta (8)"],
        ),
      ]),
      h.div([h.Class("controls")], [
        h.label([], [
          "Latency: ",
          h.input([
            h.Type("range"),
            h.Min(0),
            h.Max(1200),
            h.Step(50),
            h.Value(() => demoState().latencyMs),
            h.OnInput((v: string) => {
              client.db.demo.set({ latencyMs: Number(v) });
            }),
          ]),
          h.text(() => `${demoState().latencyMs}ms`),
        ]),
        h.label([], [
          h.input([
            h.Type("checkbox"),
            h.Checked(() => demoState().blockDeletes),
            h.OnChange((checked: boolean) => {
              client.db.demo.set({ blockDeletes: checked });
            }),
          ]),
          "Block deletes (IvmAuthError)",
        ]),
      ]),
    ]),

    h.div([h.Class("panel")], [
      h.div([h.Class("controls")], [
        h.input([
          h.Type("text"),
          h.Placeholder('New todo (include "BAD" to test rollback)'),
          h.bindInput(
            () => demoState().draftTitle,
            (draftTitle) => client.db.demo.set({ draftTitle }),
          ),
        ]),
        h.button([h.Type("button"), h.OnClick(addTodo)], ["Add Todo"]),
      ]),
      h.div([h.Class("stats")], [
        h.span([], ["Server Cuts: ", h.strong([], [h.text(() => (todoStream.count(), server.stats().subscribeCount))])]),
        h.span([], ["Keyed Lists: ", h.strong([], [h.text(() => (todoStream.count(), activeKeyedListCount()))])]),
        h.span([], ["Total render() calls: ", h.strong([], [h.text(() => demoState().totalRenders)])]),
      ]),
    ]),

    h.keyedList(mounted.rows, {
      tag: "ul",
      attrs: h.Class("todo-list"),
      render: (entry, key) => {
        const myRenderCount = 1;
        client.db.demo.update((d) => ({ ...d, totalRenders: d.totalRenders + 1 }));
        return h.li(
          [
            h.DataKey(key),
            h.Class(() => {
              const cur = entry();
              return {
                row: true,
                waiting: cur.waiting,
                error: AsyncResult.isFailure(cur),
                done: AsyncResult.isSuccess(cur) && cur.value.done,
              };
            }),
          ],
          [
            h.matchEntry(entry, {
              onInitial: () => h.span([], ["Loading…"]),
              onFailure: (cause, res) => [
                h.div([h.Class("error-banner")], [
                  h.text(() => {
                    const err = Cause.findErrorOption(cause());
                    const label = Option.isSome(err)
                      ? isIvmAuthError(err.value)
                        ? `Auth Denied: ${err.value.message}`
                        : String(err.value)
                      : "Mutation failed";
                    const prev = res();
                    const prevTitle =
                      AsyncResult.isFailure(prev) && Option.isSome(prev.previousSuccess)
                        ? prev.previousSuccess.value.value.title
                        : key;
                    return `${label} (kept confirmed row: "${prevTitle}")`;
                  }),
                ]),
                h.button(
                  [
                    h.Type("button"),
                    h.OnClick(() =>
                      client.db.todos.update(key, (r) => ({ ...r, done: r.done })),
                    ),
                  ],
                  ["Retry / Clear"],
                ),
              ],
              onSuccess: (todo, res) => [
                h.div([h.Class("row-top")], [
                  h.input([
                    h.Type("checkbox"),
                    h.Checked(() => todo().done),
                    h.OnChange((checked: boolean) => {
                      client.db.todos.patch(key, { done: checked });
                    }),
                  ]),
                  h.span([h.Class("title")], [h.text(() => todo().title)]),
                  h.span([h.Class("badge")], [`render #${myRenderCount}`]),
                  h.span(
                    [h.Class(() => ["badge", res().waiting ? "saving" : "saved"])],
                    [h.text(() => (res().waiting ? "saving…" : "saved"))],
                  ),
                  h.button(
                    [
                      h.Type("button"),
                      h.OnClick(() =>
                        server.insert(comments, {
                          id: `${key}-c-${++nextId}`,
                          todoId: key,
                          body: `Server push comment @ ${new Date().toLocaleTimeString()}`,
                        }),
                      ),
                    ],
                    ["+ Comment"],
                  ),
                  h.button(
                    [
                      h.Type("button"),
                      h.Class("danger"),
                      h.OnClick(() => client.db.todos.delete(key)),
                    ],
                    ["Delete"],
                  ),
                ]),
                h.keyedList(untrack(() => todo().comments), {
                  tag: "ul",
                  attrs: h.Class("comments"),
                  render: (commentEntry) =>
                    h.li([], [
                      h.matchEntry(commentEntry, {
                        onSuccess: (c) => h.text(() => c().body),
                        onInitial: () => "…",
                      }),
                    ]),
                }),
              ],
            }),
          ],
        );
      },
    }),
  ]);
});

mountDevtools(client);
