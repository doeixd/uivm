/**
 * End-to-end runnable demo exercising the compiled `@doeixd/uivm` package:
 *   - @doeixd/uivm/core (AsyncResult, Cause, Option, IvmAuthError, wire codec)
 *   - @doeixd/uivm/server (createServer, dehydrateCut)
 *   - @doeixd/uivm/client (createClient, hydrateClient, tx, preload)
 *   - @doeixd/uivm/dom (SolidJS 2.0 fine-grained h proxy, h.keyedList, h.matchEntry)
 *
 * Run with: npm run example:todo
 */
import { Window } from "happy-dom";

// Set up a lightweight browser DOM environment before importing @doeixd/uivm/dom
const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  Node: win.Node,
  Element: win.Element,
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  Comment: win.Comment,
  Text: win.Text,
  Event: win.Event,
  MouseEvent: win.MouseEvent,
});

const { untrack } = await import("solid-js");
const { AsyncResult, Cause, Option, isIvmAuthError } = await import("@doeixd/uivm/core");
const {
  createClient,
  createInMemoryTransport,
  defineView,
  eq,
  hydrateClient,
  include,
  localTable,
  table,
} = await import("@doeixd/uivm/client");
const { createServer, dehydrateCut } = await import("@doeixd/uivm/server");
const { activeKeyedListCount, h, mount } = await import("@doeixd/uivm/dom");

// 1. Declare server-owned and browser-owned tables
const todos = table("todos", {
  key: "id",
  validate: (row) => typeof row.title === "string" && row.title.trim().length > 0,
  authorize: ({ op }) => op !== "delete",
});
const comments = table("comments", { key: "id" });
const route = localTable("route", { key: "id" });

// 2. Define one shared relational query across server + local tables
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

// 3. Boot server with seed data
const transport = createInMemoryTransport();
const server = createServer({
  transport: transport.server,
  views: [projectTodos],
  tables: [todos, comments],
  initialData: {
    todos: [
      { id: "t1", projectId: "p1", title: "Wire cut-line planner", done: false },
      { id: "t2", projectId: "p1", title: "Verify SolidJS 2.0 DOM", done: true },
      { id: "t3", projectId: "p2", title: "Launch @doeixd/uivm", done: false },
    ],
    comments: [
      { id: "c1", todoId: "t1", body: "Indexed with BasicIndex!" },
      { id: "c2", todoId: "t1", body: "1 multiplexed cut subscription" },
      { id: "c3", todoId: "t3", body: "Project 2 comment" },
    ],
  },
});

// 4. SSR confirmed-only dehydration -> synchronous client hydration (FR-4)
const ssrSnapshot = dehydrateCut(server, projectTodos, { "route.projectId": ["p1"] });
console.log(
  "[1] SSR snapshot for p1:",
  ssrSnapshot.tables.todos.map((t) => t.id),
  "| comments:",
  ssrSnapshot.tables.comments.map((c) => c.id),
);

const client = createClient({
  transport: transport.client,
  views: [projectTodos],
  localData: { route: [{ id: "active", projectId: "p1" }] },
});
hydrateClient(client, ssrSnapshot);

const mounted = client.mount(projectTodos);
console.log("[2] Hydrated synchronously before first frame:", mounted.rows.keys());

// 5. Mount fine-grained SolidJS 2.0 DOM tree
const root = document.createElement("div");
document.body.appendChild(root);

let renderCalls = 0;
const handle = mount(root, () =>
  h.keyedList(mounted.rows, {
    tag: "ul",
    attrs: h.Class("todo-list"),
    render: (entry, key) => {
      renderCalls++;
      return h.li(
        [
          h.DataKey(key),
          h.Class(() => ({
            row: true,
            done: AsyncResult.isSuccess(entry()) && entry().value.done,
          })),
        ],
        [
          h.matchEntry(entry, {
            onSuccess: (todo, res) => [
              h.span([h.Class("title")], [h.text(() => todo().title)]),
              h.small([h.Class("state")], [h.text(() => (res().waiting ? "saving…" : "saved"))]),
              h.keyedList(untrack(() => todo().comments), {
                tag: "ul",
                attrs: h.Class("comments"),
                render: (comment) =>
                  h.li([], [
                    h.matchEntry(comment, {
                      onSuccess: (c) => h.text(() => c().body),
                    }),
                  ]),
              }),
            ],
            onFailure: (cause) =>
              h.span([h.Class("error")], [
                h.text(() => {
                  const err = Cause.findErrorOption(cause());
                  return Option.isSome(err)
                    ? `${isIvmAuthError(err.value) ? "AUTH" : "ERR"}: ${err.value.message}`
                    : "Error";
                }),
              ]),
          }),
        ],
      );
    },
  }),
);

await transport.idle();
console.log(
  "[3] Mounted DOM:",
  `${root.querySelectorAll(".todo-list > li").length} todos,`,
  `${root.querySelectorAll(".comments > li").length} comments,`,
  `server subscriptions: ${server.stats().subscribeCount},`,
  `renderCalls: ${renderCalls}`,
);

// 6. Optimistic write -> instant DOM update with 0 additional render() calls!
const beforeRenders = renderCalls;
const toggleTx = client.tx.update(todos, "t1", (r) => ({ ...r, done: true }));
const t1El = root.querySelector('[data-key="t1"]');
console.log(
  "[4] Optimistic toggle (sync):",
  `done=${t1El.classList.contains("done")},`,
  `state="${t1El.querySelector(".state").textContent}",`,
  `extra renderCalls=${renderCalls - beforeRenders}`,
);

await toggleTx.when("settled");
await transport.idle();
console.log(
  "[5] Confirmed toggle:",
  `state="${t1El.querySelector(".state").textContent}",`,
  `extra renderCalls=${renderCalls - beforeRenders}`,
);

// 7. Authorization gate rejection -> rollback to Failure(previousSuccess)
const deniedTx = client.tx.delete(todos, "t1");
await deniedTx.when("settled").catch(() => {});
await transport.idle();
console.log(
  "[6] Denied delete rendered inline:",
  root.querySelector('[data-key="t1"] .error').textContent,
);

// 8. Switch route localTable -> parameterized cut transitions p1 -> p2
client.tx.update(route, "active", (r) => ({ ...r, projectId: "p2" }));
console.log(
  "[7] Route switching p1->p2 (old rows stay visible while waiting):",
  mounted.rows.keys(),
  `t2.waiting=${mounted.rows.get("t2").waiting}`,
);
await transport.idle();
console.log(
  "[8] Route settled on p2:",
  mounted.rows.keys(),
  `comments=${root.querySelectorAll(".comments > li").length}`,
);

// 9. Clean teardown -> 0 active lists, 0 active cuts
handle.unmount();
mounted.dispose();
await transport.idle();
console.log(
  "[9] Cleanup verified:",
  `activeKeyedLists=${activeKeyedListCount()},`,
  `serverActiveCuts=${server.stats().activeCuts}`,
);

client.dispose();
server.close();
