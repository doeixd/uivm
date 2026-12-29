/**
 * End-to-end runnable showcase of `@doeixd/uivm` v0.3.3+:
 *   - Declarative `defineDb({ todos: server(...), comments: server(...) })`
 *   - Unified parameterized `view("projectTodos", { from, params, query })` with nested `include(...)`
 *   - Confirmed-only SSR `dehydrateCut` -> synchronous `hydrateClient`
 *   - Solid 2.0 props-object `h` + `h.for` + `h.matchEntry` + `defineComponent`
 *   - Passive `withDevtools(h, createDevtoolsRecorder())` + `inspectDomNode()` attribution
 *   - Optimistic mutation (0 extra `render()` calls), server RBAC `IvmAuthError` rollback
 *   - Parameter transition via `mounted.updateParams` (FR-6: old rows stay visible with `waiting: true`)
 *   - Clean teardown verifying 0 leaked keyed lists, bindings, and server cuts
 *
 * Run with: npm run example:todo
 */
import assert from "node:assert/strict";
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

const { AsyncResult, Cause, Option, isIvmAuthError } = await import("@doeixd/uivm/core");
const {
  createInMemoryTransport,
  defineDb,
  eq,
  hydrateClient,
  include,
  param,
  server: serverTable,
  view,
} = await import("@doeixd/uivm/client");
const { createServer, dehydrateCut } = await import("@doeixd/uivm/server");
const {
  activeKeyedListCount,
  createDevtoolsRecorder,
  defineComponent,
  h,
  mount,
  trackFieldReads,
  withDevtools,
} = await import("@doeixd/uivm/dom");
const { inspectDomNode } = await import("@doeixd/uivm/devtools");

// 1. Declarative schema — no manual `route` localTable needed!
const db = defineDb({
  todos: serverTable({
    key: "id",
    validate: (row) => typeof row.title === "string" && row.title.trim().length > 0,
    authorize: ({ op }) => op !== "delete",
  }),
  comments: serverTable({ key: "id" }),
});

// 2. Unified parameterized relational view with nested `include(...)`
const projectTodos = view("projectTodos", {
  from: { todos: db.todos, comments: db.comments },
  params: { projectId: param.string("p1") },
  query: (q, t, p) =>
    q
      .from({ todos: t.todos })
      .where(({ todos: todo }) => eq(todo.projectId, p.projectId))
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
  tables: db,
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

// 4. Confirmed-only SSR dehydration -> synchronous client hydration (FR-4)
const projectParamKey = projectTodos.plan.params[0].key; // "__uivm_route.projectId"
const ssrSnapshot = dehydrateCut(server, projectTodos, { [projectParamKey]: ["p1"] });
assert.deepEqual(
  ssrSnapshot.tables.todos.map((t) => t.id),
  ["t1", "t2"],
);
assert.deepEqual(
  ssrSnapshot.tables.comments.map((c) => c.id),
  ["c1", "c2"],
);
console.log(
  "[1] SSR snapshot for p1:",
  ssrSnapshot.tables.todos.map((t) => t.id),
  "| comments:",
  ssrSnapshot.tables.comments.map((c) => c.id),
);

const client = db.createClient({
  transport: transport.client,
  views: [projectTodos],
  persist: false,
});
hydrateClient(client, ssrSnapshot);

const mounted = client.mount(projectTodos);
assert.deepEqual(mounted.rows.keys(), ["t1", "t2"]);
console.log("[2] Hydrated synchronously before first frame:", mounted.rows.keys());

// 5. Higher-order `defineComponent` + modern props-object `h` + `h.for` + `h.matchEntry`
let renderCalls = 0;

const TodoRow = defineComponent("TodoRow", (b, { entry, key }) => {
  renderCalls++;
  return b.li(
    {
      "data-key": key,
      class: () => ({
        row: true,
        done: AsyncResult.isSuccess(entry()) && entry().value.done,
      }),
    },
    b.matchEntry(entry, {
      onSuccess: (todo, res) => {
        const tracked = trackFieldReads(todo);
        return [
          b.span({ class: "title" }, () => tracked().title),
          b.small({ class: "state" }, () => (res().waiting ? "saving…" : "saved")),
          b.for(() => tracked().comments, {
            tag: "ul",
            itemTag: "li",
            attrs: { class: "comments" },
            itemAttrs: (commentId) => ({ "data-comment-key": commentId }),
            render: (comment) => b.span({ class: "comment-body" }, () => comment().body),
          }),
        ];
      },
      onFailure: (cause) =>
        b.span({ class: "error" }, () => {
          const err = Cause.findErrorOption(cause());
          return Option.isSome(err)
            ? `${isIvmAuthError(err.value) ? "AUTH" : "ERR"}: ${err.value.message}`
            : "Error";
        }),
    }),
  );
});

const TodoBoard = defineComponent("TodoBoard", (b, { viewMount }) =>
  b.div(
    { class: "todo-board", "data-view": projectTodos.name },
    b.keyedList(viewMount.rows, {
      tag: "ul",
      attrs: { class: "todo-list" },
      render: (entry, key) => TodoRow.with(b, { entry, key }),
    }),
  ),
);

// Passive single-pass DevTools instrumentation — zero extra accessor calls
const recorder = createDevtoolsRecorder();
const tracedH = withDevtools(h, recorder, { definitionId: projectTodos.name });

const root = document.createElement("div");
document.body.appendChild(root);

const handle = mount(root, () => TodoBoard.with(tracedH, { viewMount: mounted }));
await transport.idle();

assert.equal(root.querySelectorAll(".todo-list > li").length, 2);
assert.equal(root.querySelectorAll(".comments > li").length, 2);
assert.equal(server.stats().subscribeCount, 1);

const titleEl = root.querySelector('[data-key="t1"] .title');
const attribution = inspectDomNode(titleEl);
assert.equal(attribution?.resolved.component, "TodoRow");
assert.equal(attribution?.resolved.view, "projectTodos");
assert.equal(attribution?.resolved.key, "t1");
console.log(
  "[3] Mounted DOM:",
  `${root.querySelectorAll(".todo-list > li").length} todos,`,
  `${root.querySelectorAll(".comments > li").length} comments,`,
  `server subscriptions: ${server.stats().subscribeCount},`,
  `renderCalls: ${renderCalls}`,
);
console.log(
  "[4] inspectDomNode(.title):",
  `component=${attribution.resolved.component},`,
  `view=${attribution.resolved.view},`,
  `key=${attribution.resolved.key},`,
  `tracedBindings=${recorder.bindings.size}`,
);

// 6. Optimistic toggle -> instant DOM update with 0 additional render() calls
const beforeRenders = renderCalls;
const toggleTx = client.db.todos.patch("t1", { done: true });
const t1El = root.querySelector('[data-key="t1"]');
assert.equal(t1El.classList.contains("done"), true);
assert.equal(t1El.querySelector(".state").textContent, "saving…");
assert.equal(renderCalls - beforeRenders, 0);
console.log(
  "[5] Optimistic toggle (sync):",
  `done=${t1El.classList.contains("done")},`,
  `state="${t1El.querySelector(".state").textContent}",`,
  `extra renderCalls=${renderCalls - beforeRenders}`,
);

await toggleTx.when("settled");
await transport.idle();
assert.equal(t1El.querySelector(".state").textContent, "saved");
assert.equal(renderCalls - beforeRenders, 0);
console.log(
  "[6] Confirmed toggle:",
  `state="${t1El.querySelector(".state").textContent}",`,
  `extra renderCalls=${renderCalls - beforeRenders}`,
);

// 7. Server RBAC `IvmAuthError` rejection -> rollback rendered inline
const deniedTx = client.db.todos.delete("t1");
await deniedTx.when("settled").catch(() => {});
await transport.idle();
const errText = root.querySelector('[data-key="t1"] .error')?.textContent ?? "";
assert.match(errText, /^AUTH:/);
console.log("[7] Denied delete rendered inline:", errText);

// 8. Parameter transition p1 -> p2 via `mounted.updateParams` (FR-6: old rows stay visible with `waiting: true`)
const buildsBeforeSwitch = server.stats().arrangementBuilds;
mounted.updateParams({ [projectParamKey]: ["p2"] });
client.singleton(projectTodos.tables.$params).set({ projectId: "p2" });
assert.deepEqual(mounted.rows.keys(), ["t1", "t2"]);
assert.equal(mounted.rows.get("t2")?.waiting, true);
console.log(
  "[8] Param transition p1->p2 (old rows stay visible while waiting):",
  mounted.rows.keys(),
  `t2.waiting=${mounted.rows.get("t2").waiting}`,
);

await transport.idle();
assert.deepEqual(mounted.rows.keys(), ["t3"]);
assert.equal(root.querySelectorAll(".comments > li").length, 1);
assert.equal(server.stats().arrangementBuilds, buildsBeforeSwitch);
console.log(
  "[9] Param settled on p2:",
  mounted.rows.keys(),
  `comments=${root.querySelectorAll(".comments > li").length},`,
  `serverArrangementRebuilds=${server.stats().arrangementBuilds - buildsBeforeSwitch}`,
);

// 9. Clean teardown -> 0 active lists, 0 leaked devtools bindings, 0 active cuts
handle.unmount();
mounted.dispose();
await transport.idle();
assert.equal(activeKeyedListCount(), 0);
assert.equal(recorder.bindings.size, 0);
assert.equal(server.stats().activeCuts, 0);
console.log(
  "[10] Cleanup verified:",
  `activeKeyedLists=${activeKeyedListCount()},`,
  `devtoolsBindings=${recorder.bindings.size},`,
  `serverActiveCuts=${server.stats().activeCuts}`,
);

client.dispose();
server.close();
