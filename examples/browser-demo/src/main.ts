import { AsyncResult, Cause, Option, isIvmAuthError, type Entry, type LiveStream } from "@doeixd/uivm/core";
import {
  createId,
  createInMemoryTransport,
  defineDb,
  eq,
  include,
  param,
  server as serverTable,
  singleton,
  view,
  type Transport,
} from "@doeixd/uivm/client";
import { createServer } from "@doeixd/uivm/server";
import {
  activeKeyedListCount,
  createDevtoolsRecorder,
  createDraft,
  defineComponent,
  h,
  mount,
  trackFieldReads,
  withDevtools,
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

interface TodoRowData {
  readonly id: string;
  readonly title: string;
  readonly done: boolean;
  readonly comments: LiveStream<{ readonly id: string; readonly body: string }>;
}

type StatusFilter = "all" | "open" | "done";

const STATUS_FILTERS: readonly { readonly value: StatusFilter; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "done", label: "Done" },
];

let isDeleteBlocked = (): boolean => false;

// 1. Declarative schema: server-owned tables + browser-owned singletons (no manual route table!)
const db = defineDb({
  todos: serverTable<Todo>({
    key: "id",
    defaultId: createId,
    validate: (row) => {
      if (row.title.trim().length === 0) return [{ path: "title", message: "Enter a todo title." }];
      if (row.title.toUpperCase().includes("BAD")) {
        return [{ path: "title", message: 'Titles cannot contain "BAD".' }];
      }
      return true;
    },
    authorize: ({ op }): boolean => !(isDeleteBlocked() && op === "delete"),
  }),
  comments: serverTable<Comment>({ key: "id", defaultId: createId }),
  filters: singleton({
    projectId: "alpha" as "alpha" | "beta",
    status: "all" as StatusFilter,
    search: "",
  }),
  todoDraft: singleton({ title: "" }),
  demo: singleton({
    latencyMs: 350,
    blockDeletes: false,
    totalRenders: 0,
  }),
});

// 2. Unified relational view with declarative reactive params (`param.string("alpha")`)
const projectTodos = view("projectTodos", {
  from: { todos: db.todos, comments: db.comments },
  params: { projectId: param.string("alpha") },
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

// 3. Client-derived view right of the cut line: live search + status pills at 0 server round-trips!
const filteredTodos = view("filteredTodos", {
  from: projectTodos,
  state: { filters: db.filters },
  filter: (todo, { filters }) => {
    if (filters.status === "open" && todo.done) return false;
    if (filters.status === "done" && !todo.done) return false;
    const needle = filters.search.trim().toLowerCase();
    return needle.length === 0 || todo.title.toLowerCase().includes(needle);
  },
});

// Wrap in-memory transport with a configurable network delay so optimistic
// `waiting: true` states and server cut transitions are visibly observable.
let getLatencyMs = (): number => 350;
function withLatency(base: Transport): Transport {
  return {
    send(message) {
      const ms = getLatencyMs();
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
    done: i % 4 === 0,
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
isDeleteBlocked = () => client.db.demo().blockDeletes;
getLatencyMs = () => client.db.demo().latencyMs;

// Mount derived view with reactive projectId param (server cut switches on tab change;
// status pills & search refine locally right of the cut line with 0 server round-trips).
const mounted = client.mount(filteredTodos, {
  params: { projectId: () => client.db.filters().projectId },
});

// 4. Mount DevTools overlay & passive DOM tracing builder (`withDevtools` + `defineComponent`)
const devtools = mountDevtools(client);
const domRecorder = createDevtoolsRecorder();
domRecorder.subscribe((ev) => {
  if (ev.type === "dom-write" && devtools.recorder.isProfiling()) {
    devtools.recorder.record({
      origin: "browser",
      definitionId: ev.componentName ?? "filteredTodos",
      instanceId: ev.bindingId,
      kind: "reconcile",
      ...(ev.deps && ev.deps.length > 0 ? { fields: ev.deps } : {}),
      meta: { kind: ev.kind },
    });
  }
});
const th = withDevtools(h, domRecorder, { definitionId: "filteredTodos" });

let nextId = 100;

const CommentItem = defineComponent<{ readonly comment: () => { readonly id: string; readonly body: string } }>(
  "CommentItem",
  (bh, { comment }) => {
    const tracked = trackFieldReads(comment);
    return bh.span({}, () => tracked().body);
  },
);

const TodoRow = defineComponent<{
  readonly entry: () => Entry<TodoRowData, unknown>;
  readonly key: string;
}>("TodoRow", (bh, { entry, key }) => {
  const myRenderCount = 1;
  client.db.demo.update((d) => ({ ...d, totalRenders: d.totalRenders + 1 }));

  return bh.li(
    {
      "data-key": key,
      class: () => {
        const cur = entry();
        return {
          row: true,
          waiting: cur.waiting,
          error: AsyncResult.isFailure(cur),
          done: AsyncResult.isSuccess(cur) && cur.value.done,
        };
      },
    },
    bh.matchEntry(entry, {
      onInitial: () => bh.span({}, "Loading…"),
      onFailure: (cause, res) => [
        bh.div({ class: "error-banner" }, () => {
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
        bh.button(
          {
            type: "button",
            onClick: () => client.db.todos.update(key, (r) => ({ ...r, done: r.done })),
          },
          "Retry / Clear",
        ),
      ],
      onSuccess: (todo, res) => {
        const trackedTodo = trackFieldReads(todo);
        return [
          bh.div(
            { class: "row-top" },
            bh.input({
              type: "checkbox",
              checked: () => trackedTodo().done,
              onChange: (done) => client.db.todos.patch(key, { done: Boolean(done) }),
            }),
            bh.span({ class: "title" }, () => trackedTodo().title),
            bh.span({ class: "badge" }, `render #${myRenderCount}`),
            bh.span(
              { class: () => ["badge", res().waiting ? "saving" : "saved"] },
              () => (res().waiting ? "saving…" : "saved"),
            ),
            bh.button(
              {
                type: "button",
                onClick: () =>
                  server.insert(db.comments, {
                    id: `${key}-c-${++nextId}`,
                    todoId: key,
                    body: `Server push comment @ ${new Date().toLocaleTimeString()}`,
                  }),
              },
              "+ Comment",
            ),
            bh.button(
              {
                type: "button",
                class: "danger",
                onClick: () => client.db.todos.delete(key),
              },
              "Delete",
            ),
          ),
          bh.for(() => trackedTodo().comments, {
            tag: "ul",
            attrs: { class: "comments" },
            itemTag: "li",
            onInitial: () => "…",
            render: (comment) => CommentItem.with(bh, { comment }),
          }),
        ];
      },
    }),
  );
});

const TodoDemoApp = defineComponent("TodoDemoApp", (bh) => {
  const { filters: filtersState, demo: demoState, todoDraft: todoDraftState } = client.db;
  const draft = createDraft(todoDraftState);

  const addTodo = () => {
    const projectId = filtersState().projectId;
    draft.insert(
      client.db.todos,
      {
        id: "",
        projectId,
        title: draft().title.trim(),
        done: false,
      },
      { reset: { title: "" } },
    );
  };

  return bh.div(
    { class: "shell" },
    bh.header(
      {},
      bh.h1({}, "@doeixd/uivm — Live Interactive Demo"),
      bh.p(
        {},
        "Single TanStack DB IVM query split across server & browser + SolidJS 2.0 fine-grained DOM. Open the DevTools Element Picker to inspect live components, rows, and tracked field bindings.",
      ),
    ),

    // Project switcher + transport / RBAC controls
    bh.div(
      { class: "panel" },
      bh.div(
        { class: "tabs" },
        bh.button(
          {
            type: "button",
            class: () => ({ active: filtersState().projectId === "alpha" }),
            onClick: () => filtersState.set({ projectId: "alpha" }),
          },
          "Project Alpha (12)",
        ),
        bh.button(
          {
            type: "button",
            class: () => ({ active: filtersState().projectId === "beta" }),
            onClick: () => filtersState.set({ projectId: "beta" }),
          },
          "Project Beta (8)",
        ),
      ),
      bh.div(
        { class: "controls" },
        bh.label(
          {},
          "Latency: ",
          bh.input({
            type: "range",
            min: 0,
            max: 1200,
            step: 50,
            value: () => demoState().latencyMs,
            onInput: (v) => demoState.set({ latencyMs: Number(v) }),
          }),
          () => `${demoState().latencyMs}ms`,
        ),
        bh.label(
          {},
          bh.input({
            type: "checkbox",
            checked: () => demoState().blockDeletes,
            onChange: (blockDeletes) => demoState.set({ blockDeletes: Boolean(blockDeletes) }),
          }),
          "Block deletes (IvmAuthError)",
        ),
      ),
    ),

    // Local client-derived filter bar (0 server round-trips!)
    bh.div(
      { class: "panel" },
      bh.div(
        { class: "pills" },
        bh.for(STATUS_FILTERS, (item) =>
          bh.button(
            {
              type: "button",
              class: () => ({ pill: true, active: filtersState().status === item.value }),
              onClick: () => filtersState.set({ status: item.value }),
            },
            item.label,
          ),
        ),
      ),
      bh.div(
        { class: "controls" },
        bh.input({
          type: "search",
          placeholder: "Filter live (0 server round-trips)…",
          bind: filtersState.field("search"),
        }),
        bh.span({ class: "hint" }, () => `${mounted.count()} / ${mounted.parent.count()} shown`),
      ),
    ),

    // Validated create form + live stats
    bh.div(
      { class: "panel" },
      bh.div(
        { class: "controls" },
        bh.input({
          type: "text",
          placeholder: 'New todo (include "BAD" to test validation)',
          attrs: draft.field("title"),
        }),
        bh.button(
          {
            type: "button",
            disabled: () => !draft.isDirty(),
            onClick: addTodo,
          },
          "Add Todo",
        ),
      ),
      bh.show(
        () => draft.error("title"),
        (err) => bh.div({ class: "error-banner", role: "alert" }, err),
      ),
      bh.div(
        { class: "stats" },
        bh.span({}, "Server Cuts: ", bh.strong({}, () => (mounted.count(), server.stats().subscribeCount))),
        bh.span({}, "Keyed Lists: ", bh.strong({}, () => (mounted.count(), activeKeyedListCount()))),
        bh.span({}, "Total render() calls: ", bh.strong({}, () => demoState().totalRenders)),
      ),
    ),

    // Keyed list of filtered todos with fault-isolating error boundary
    bh.catchError(
      () =>
        bh.list(mounted, {
          tag: "ul",
          attrs: { class: "todo-list" },
          loading: () => bh.li({ class: "row" }, "Loading live cut…"),
          empty: () =>
            bh.li(
              { class: "row" },
              () =>
                mounted.parent.count() > 0
                  ? "No todos match the current filter."
                  : "No todos in this project yet.",
            ),
          render: (entry, key) => TodoRow.with(bh, { entry, key }),
        }),
      ({ error, reset }) =>
        bh.div(
          { class: "error-banner", role: "alert" },
          `Demo error: ${error instanceof Error ? error.message : String(error)} `,
          bh.button({ type: "button", onClick: reset }, "Retry"),
        ),
    ),
  );
});

mount("#app", () => TodoDemoApp.with(th));
