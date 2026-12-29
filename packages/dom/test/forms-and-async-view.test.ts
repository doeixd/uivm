// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLoadingBoundary, createRoot, createSignal, Errored, Loading } from "solid-js";
import {
  AsyncResult,
  Cause,
  createLiveValue,
  IvmNotFoundError,
  Option,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import {
  createMemoryHarness,
  defineView,
  table,
} from "@doeixd/uivm-planner";
import {
  createFilters,
  createForm,
  fromDrizzle,
} from "@doeixd/uivm-planner/drizzle";
import {
  activeKeyedListCount,
  createAsyncView,
  defineControls,
  flush,
  h,
  mount,
  type AsyncMountedViewLike,
} from "../src/index.js";
import { renderToHtml } from "../src/ssr.js";

// ---------------------------------------------------------------------------
// Structural Drizzle table fixture builder (zero drizzle-orm runtime dep)
// ---------------------------------------------------------------------------

function makeCol<V = any, Primary extends boolean = false>(opts: {
  readonly name: string;
  readonly sqlType: "text" | "integer" | "real" | "blob";
  readonly dataType: "string" | "number" | "boolean" | "json" | "date" | "buffer";
  readonly columnType: string;
  readonly primary?: Primary;
  readonly notNull?: boolean;
  readonly hasDefault?: boolean;
  readonly default?: unknown;
  readonly enumValues?: readonly string[];
}) {
  return {
    name: opts.name,
    primary: (opts.primary ?? false) as Primary,
    notNull: opts.notNull ?? false,
    isUnique: false,
    hasDefault: opts.hasDefault ?? opts.default !== undefined,
    ...(opts.default !== undefined ? { default: opts.default } : {}),
    ...(opts.enumValues !== undefined ? { enumValues: opts.enumValues } : {}),
    dataType: opts.dataType,
    columnType: opts.columnType,
    getSQLType: () => opts.sqlType,
    _: { isPrimaryKey: (opts.primary ?? false) as Primary },
  };
}

function makeTable<
  Row extends object,
  Cols extends Record<string, ReturnType<typeof makeCol<any, any>>>,
>(tableName: string, columns: Cols) {
  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
    [Symbol.for("drizzle:Columns")]: columns,
    [Symbol.for("drizzle:SQLiteInlineForeignKeys")]: [],
    _: { name: tableName },
    $inferSelect: {} as Row,
    $inferInsert: {} as Row,
    ...columns,
  };
}

const PRIORITIES = ["low", "medium", "high"] as const;
const STATUSES = ["backlog", "in_progress", "done"] as const;

interface IssueRow {
  id: string;
  projectId: string;
  key: string;
  title: string;
  description: string;
  priority: (typeof PRIORITIES)[number];
  status: (typeof STATUSES)[number];
  done: boolean;
  estimate: number;
  internalSecret: string;
}

function buildPulseModel() {
  const issuesTable = makeTable<IssueRow, any>("issues", {
    id: makeCol<string, true>({
      name: "id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      primary: true,
      notNull: true,
    }),
    projectId: makeCol<string>({
      name: "project_id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    key: makeCol<string>({
      name: "key",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    title: makeCol<string>({
      name: "title",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    description: makeCol<string>({
      name: "description",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "",
    }),
    priority: makeCol<(typeof PRIORITIES)[number]>({
      name: "priority",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "medium",
      enumValues: PRIORITIES,
    }),
    status: makeCol<(typeof STATUSES)[number]>({
      name: "status",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "backlog",
      enumValues: STATUSES,
    }),
    done: makeCol<boolean>({
      name: "done",
      sqlType: "integer",
      dataType: "boolean",
      columnType: "SQLiteBoolean",
      notNull: true,
      default: false,
    }),
    estimate: makeCol<number>({
      name: "estimate",
      sqlType: "integer",
      dataType: "number",
      columnType: "SQLiteInteger",
      notNull: true,
      default: 1,
    }),
    internalSecret: makeCol<string>({
      name: "internal_secret",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "hidden",
    }),
  });

  return fromDrizzle({ issues: issuesTable }).configure({
    entities: {
      issues: {
        fields: {
          title: { trim: true, minLength: 3, maxLength: 140 },
          description: { control: "textarea", rows: 4, placeholder: "Details…" },
          priority: { label: "Priority", control: "select" },
          done: { label: "Completed" },
          estimate: { label: "Points", min: 0, max: 21, step: 1 },
        },
        publish: {
          read: [
            "id",
            "projectId",
            "key",
            "title",
            "description",
            "priority",
            "status",
            "done",
            "estimate",
          ],
          create: ["title", "description", "priority", "done", "estimate"],
          patch: ["title", "description", "priority", "done", "estimate"],
          filter: ["status", "priority", "title", "key"],
          sort: ["id", "priority"],
        },
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Mock mounted view helper for epistemic state transitions
// ---------------------------------------------------------------------------

function makeMockMountedView<Row extends { id: string }>(initial?: {
  loading?: boolean;
  entries?: Record<string, Entry<Row, unknown>>;
}) {
  let loadingVal = initial?.loading ?? false;
  const entries = new Map<string, Entry<Row, unknown>>(
    Object.entries(initial?.entries ?? {}),
  );
  const loadingListeners = new Set<(v: boolean) => void>();
  const oneListeners = new Set<(v: Entry<Row, unknown> | undefined) => void>();
  const streamListeners = new Set<(deltas: readonly Delta<Row, unknown>[]) => void>();

  const getFirstEntry = (): Entry<Row, unknown> | undefined => {
    const k = [...entries.keys()][0];
    return k !== undefined ? entries.get(k) : undefined;
  };

  const loading = createLiveValue(
    () => loadingVal,
    (l) => {
      loadingListeners.add(l);
      return () => loadingListeners.delete(l);
    },
  );
  const one = createLiveValue(
    () => getFirstEntry(),
    (l) => {
      oneListeners.add(l);
      return () => oneListeners.delete(l);
    },
  );

  const rows: LiveStream<Row, unknown> = {
    keys: () => [...entries.keys()],
    get: (key) => entries.get(key),
    entries: () => entries,
    subscribe: (l) => {
      streamListeners.add(l);
      return () => streamListeners.delete(l);
    },
    dispose() {},
  };

  const notifyAll = () => {
    const curOne = getFirstEntry();
    for (const l of [...oneListeners]) l(curOne);
    for (const l of [...streamListeners]) l([]);
  };

  const view: AsyncMountedViewLike<Row, unknown> = {
    rows,
    one,
    loading,
    values: () => {
      const out: Row[] = [];
      for (const e of entries.values()) {
        if (AsyncResult.isSuccess(e)) out.push(e.value);
      }
      return out;
    },
    first: () => {
      const e = getFirstEntry();
      return e && AsyncResult.isSuccess(e) ? e.value : undefined;
    },
    dispose() {},
  };

  return {
    view,
    setLoading(next: boolean) {
      loadingVal = next;
      for (const l of [...loadingListeners]) l(next);
    },
    setEntry(key: string, entry: Entry<Row, unknown> | undefined) {
      if (entry === undefined) entries.delete(key);
      else entries.set(key, entry);
      notifyAll();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  expect(activeKeyedListCount()).toBe(0);
});

// ---------------------------------------------------------------------------
// 1. Follow-up 6 §6 — `createAsyncView`
// ---------------------------------------------------------------------------

describe("Follow-up 6 §6: createAsyncView", () => {
  it("shares the exact same single MountedView subscription (0 extra mounts) and never suspends on optimistic waiting: true writes", async () => {
    interface Task {
      id: string;
      title: string;
      done: boolean;
    }
    const tasks = table<Task>("tasks");
    const taskById = defineView("taskById", { tasks }, (q, t) =>
      q.from({ task: t.tasks }),
    );

    const harness = createMemoryHarness({
      tables: [tasks],
      views: [taskById],
      initialData: {
        tasks: [{ id: "t-1", title: "Ship async view", done: false }],
      },
    });
    const client = harness.client;

    // Mount ONCE — createAsyncView MUST reuse this exact subscription!
    const mounted = client.mount(taskById);
    const task = createAsyncView(mounted);
    const taskList = createAsyncView(mounted, { mode: "list" });

    expect(client.status().activeCuts).toBe(1);

    // Wait for initial server frame to land
    await harness.flush();
    expect(client.status().activeCuts).toBe(1);
    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(task.loading()).toBe(false);
    expect(task.ready()).toBe(true);
    expect(task().title).toBe("Ship async view");
    expect(taskList().length).toBe(1);

    // Track Loading boundary inside Solid 2.0 while doing an optimistic write!
    let fallbackRenders = 0;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () => {
      const boundary = createLoadingBoundary(
        () => task().title,
        () => {
          fallbackRenders++;
          return "LOADING_FALLBACK";
        },
      );
      return h.div({ id: "out" }, () => boundary());
    });

    expect(container.querySelector("#out")!.textContent).toBe("Ship async view");
    expect(fallbackRenders).toBe(0);

    // Optimistic write (`waiting: true` while server ack is in flight) MUST NOT suspend!
    const tx = client.tx.patch(tasks, "t-1", { title: "Optimistic Title" });
    expect(task.loading()).toBe(false);
    expect(task.ready()).toBe(true);
    expect(task().title).toBe("Optimistic Title");
    expect(container.querySelector("#out")!.textContent).toBe("Optimistic Title");
    expect(fallbackRenders).toBe(0);

    await harness.flush();
    await tx.settled;
    expect(container.querySelector("#out")!.textContent).toBe("Optimistic Title");
    expect(fallbackRenders).toBe(0);
    expect(client.status().activeCuts).toBe(1);
    expect(harness.server.stats().subscribeCount).toBe(1);

    handle.unmount();
    mounted.dispose();
    client.dispose();
  });

  it("suspends Solid <Loading> during cold load, returns undefined under { suspend: false }, and never suspends on optimistic waiting: true", () => {
    const mock = makeMockMountedView<{ id: string; title: string }>({ loading: true });
    const suspending = createAsyncView(mock.view);
    const nonSuspending = createAsyncView(mock.view, { suspend: false });
    const listView = createAsyncView(mock.view, { mode: "list" });
    const listNonSuspending = createAsyncView(mock.view, { mode: "list", suspend: false });

    expect(suspending.loading()).toBe(true);
    expect(suspending.ready()).toBe(false);
    expect(nonSuspending()).toBeUndefined();
    expect(listNonSuspending()).toEqual([]);

    let fallbackCount = 0;
    let resolvedText = "";

    const dispose = createRoot((d) => {
      const oneBoundary = Loading({
        fallback: "SKELETON",
        get children() {
          return suspending().title;
        },
      }) as () => string;

      const listBoundary = createLoadingBoundary(
        () => listView().map((r) => r.title).join(","),
        () => {
          fallbackCount++;
          return "LIST_SKELETON";
        },
      );

      expect(oneBoundary()).toBe("SKELETON");
      expect(listBoundary()).toBe("LIST_SKELETON");
      expect(fallbackCount).toBe(1);

      // Cold load resolves -> both boundaries reveal content!
      mock.setLoading(false);
      mock.setEntry("i-1", AsyncResult.success({ id: "i-1", title: "First" }, { waiting: false }));
      flush();

      expect(oneBoundary()).toBe("First");
      expect(listBoundary()).toBe("First");
      expect(suspending.ready()).toBe(true);
      expect(suspending.loading()).toBe(false);

      // Optimistic write (`waiting: true`) MUST NOT re-suspend!
      mock.setEntry("i-1", AsyncResult.success({ id: "i-1", title: "Edited Optimistically" }, { waiting: true }));
      flush();

      expect(suspending.loading()).toBe(false);
      expect(suspending.ready()).toBe(true);
      resolvedText = oneBoundary();
      expect(resolvedText).toBe("Edited Optimistically");
      expect(listBoundary()).toBe("Edited Optimistically");
      expect(fallbackCount).toBe(1);

      return d;
    });

    dispose();
  });

  it("throws unrecoverable initial Failure into h.catchError with clean reset() recovery and Solid <Errored>, while preserving recoverable previousSuccess", () => {
    const mock = makeMockMountedView<{ id: string; title: string }>({ loading: false });
    const notFound = new IvmNotFoundError({ message: "Issue i-404 not found", table: "issues", key: "i-404" });
    mock.setEntry("i-404", AsyncResult.failure(Cause.fail(notFound)));

    const issue = createAsyncView(mock.view);
    expect(issue.ready()).toBe(false);
    expect(issue.loading()).toBe(false);
    expect(issue.error()).toBe(notFound);

    // 1. Works with `h.catchError` + recovery via `reset()`
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.catchError(
        () => h.h1({ id: "issue-title" }, () => issue().title),
        ({ error, reset }) =>
          h.div(
            { class: "err-fallback", role: "alert" },
            h.span({ class: "err-msg" }, error instanceof Error ? error.message : String(error)),
            h.button({ type: "button", id: "retry-btn", onClick: reset }, "Retry"),
          ),
      ),
    );

    expect(container.querySelector(".err-fallback")).toBeTruthy();
    expect(container.querySelector(".err-msg")!.textContent).toBe("Issue i-404 not found");

    // Recover the view and click Retry -> mounts live content cleanly!
    mock.setEntry("i-404", AsyncResult.success({ id: "i-404", title: "Recovered Issue" }, { waiting: false }));
    (container.querySelector("#retry-btn") as HTMLButtonElement).click();
    flush();

    expect(container.querySelector(".err-fallback")).toBeNull();
    expect(container.querySelector("#issue-title")!.textContent).toBe("Recovered Issue");

    // Recoverable Failure (with previousSuccess) MUST NOT crash the boundary!
    const prev = AsyncResult.success({ id: "i-404", title: "Recovered Issue" }, { waiting: false });
    const transientErr = new Error("Temporary write conflict");
    mock.setEntry(
      "i-404",
      AsyncResult.failure(Cause.fail(transientErr), { previousSuccess: Option.some(prev) }),
    );
    flush();

    expect(container.querySelector(".err-fallback")).toBeNull();
    expect(container.querySelector("#issue-title")!.textContent).toBe("Recovered Issue");
    expect(issue.error()).toBe(transientErr);
    expect(issue.ready()).toBe(true);

    handle.unmount();

    // 2. Also works with Solid 2.0 `<Errored>`
    mock.setEntry("i-404", AsyncResult.failure(Cause.fail(notFound)));
    const disposeSolid = createRoot((d) => {
      const errored = Errored({
        fallback: (err) => `SOLID_ERROR:${(err() as Error).message}`,
        get children() {
          return issue().title;
        },
      }) as () => string;
      expect(errored()).toBe("SOLID_ERROR:Issue i-404 not found");
      return d;
    });
    disposeSolid();
  });

  it("keeps @doeixd/uivm/dom free of @tanstack/db and @doeixd/uivm-planner runtime imports", () => {
    const domDist = readFileSync(resolve(process.cwd(), "packages/dom/dist/index.js"), "utf8");
    const formsDist = readFileSync(resolve(process.cwd(), "packages/dom/dist/forms-and-async.js"), "utf8");
    for (const bundle of [domDist, formsDist]) {
      expect(bundle).not.toMatch(/from\s+["']@tanstack\/db/);
      expect(bundle).not.toMatch(/import\s+["']@tanstack\/db/);
      expect(bundle).not.toMatch(/from\s+["']@doeixd\/uivm-planner/);
      expect(bundle).not.toMatch(/import\s+["']@doeixd\/uivm-planner/);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Follow-up 7 §§6–7 — `h.formFor`, `h.field`, `h.submit`, `defineControls`
// ---------------------------------------------------------------------------

describe("Follow-up 7 §§6–7: h.formFor, h.field, h.submit, defineControls", () => {
  it("wires a real fromDrizzle(...).form(...) + createForm(...) through browser DOM submit, validation role='alert', pending submit, hidden context, and partial reset", async () => {
    const pulse = buildPulseModel();
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: {
        title: { label: "Issue title", placeholder: "New issue title…" },
        description: true,
        priority: true,
        done: true,
        estimate: true,
      },
      context: ["projectId"],
      reset: { title: "" },
    });

    const [projectId, setProjectId] = createSignal("p-core");
    let resolveSubmit!: (val: { id: string }) => void;
    const submittedPayloads: Array<{ input: any; context: any }> = [];

    const form = createForm(quickCreate, {
      context: { projectId: () => projectId() },
      submit: ({ input, context }) => {
        submittedPayloads.push({ input, context });
        return new Promise<{ id: string }>((resolve) => {
          resolveSubmit = resolve;
        });
      },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () =>
      h.formFor(form, {
        class: "issue-create-form",
        submitLabel: "Create issue",
        pendingLabel: "Creating…",
      }),
    );

    const formEl = container.querySelector("form.uivm-form.issue-create-form") as HTMLFormElement;
    expect(formEl).toBeTruthy();
    expect(formEl.getAttribute("method")).toBe("post");
    expect(formEl.getAttribute("action")).toBe("/api/uivm/form/issue");

    // Hidden context input rendered and reactive
    const hiddenProject = formEl.querySelector('input[type="hidden"][name="projectId"]') as HTMLInputElement;
    expect(hiddenProject).toBeTruthy();
    expect(hiddenProject.value).toBe("p-core");

    setProjectId("p-mobile");
    flush();
    expect(hiddenProject.value).toBe("p-mobile");

    // Labels and controls wired with matching IDs
    const titleInput = formEl.querySelector(`#${form.fields.title.id}`) as HTMLInputElement;
    const titleLabel = formEl.querySelector(`label[for="${form.fields.title.id}"]`) as HTMLLabelElement;
    const descTextarea = formEl.querySelector(`textarea#${form.fields.description.id}`) as HTMLTextAreaElement;
    const prioritySelect = formEl.querySelector(`select#${form.fields.priority.id}`) as HTMLSelectElement;
    const doneCheckbox = formEl.querySelector(`input[type="checkbox"]#${form.fields.done.id}`) as HTMLInputElement;
    const estimateInput = formEl.querySelector(`input[type="number"]#${form.fields.estimate.id}`) as HTMLInputElement;
    const submitBtn = formEl.querySelector('button[type="submit"]') as HTMLButtonElement;

    expect(titleLabel.textContent).toBe("Issue title");
    expect(titleInput.placeholder).toBe("New issue title…");
    expect(titleInput.getAttribute("aria-invalid")).toBe("false");
    expect(descTextarea.getAttribute("rows")).toBe("4");
    expect([...prioritySelect.options].map((o) => o.value)).toEqual(["low", "medium", "high"]);
    expect(prioritySelect.value).toBe("medium");
    expect(doneCheckbox.checked).toBe(false);
    expect(estimateInput.value).toBe("1");
    expect(submitBtn.textContent).toBe("Create issue");
    expect(submitBtn.disabled).toBe(false);

    // 1. Submit invalid short title -> shows field role="alert", aria-invalid="true", aria-describedby, and form error summary
    titleInput.value = "ab";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    flush();

    expect(submittedPayloads.length).toBe(0);
    expect(titleInput.getAttribute("aria-invalid")).toBe("true");
    expect(titleInput.getAttribute("aria-describedby")).toBe(form.fields.title.errorId);
    const fieldErrorEl = formEl.querySelector(`#${form.fields.title.errorId}`) as HTMLElement;
    expect(fieldErrorEl).toBeTruthy();
    expect(fieldErrorEl.getAttribute("role")).toBe("alert");
    expect(fieldErrorEl.textContent).toMatch(/at least 3/i);
    const formErrorEl = formEl.querySelector(".uivm-form-error[role='alert']") as HTMLElement;
    expect(formErrorEl).toBeTruthy();

    // 2. Fix title, update textarea, select, checkbox, and number -> errors clear immediately
    titleInput.value = "  Fix login bug  ";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    descTextarea.value = "Repro steps";
    descTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    prioritySelect.value = "high";
    prioritySelect.dispatchEvent(new Event("change", { bubbles: true }));
    doneCheckbox.checked = true;
    doneCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    estimateInput.value = "5";
    estimateInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    expect(titleInput.getAttribute("aria-invalid")).toBe("false");
    expect(formEl.querySelector(`#${form.fields.title.errorId}`)).toBeNull();

    // 3. Submit valid form -> submit button disables with pending label while in flight
    formEl.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    flush();

    expect(submittedPayloads.length).toBe(1);
    expect(submittedPayloads[0]).toEqual({
      input: {
        title: "Fix login bug",
        description: "Repro steps",
        priority: "high",
        done: true,
        estimate: 5,
      },
      context: { projectId: "p-mobile" },
    });
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe("Creating…");
    expect(submitBtn.getAttribute("aria-busy")).toBe("true");

    // 4. Settle submission -> button re-enables, title resets to "", priority stays "high"
    resolveSubmit({ id: "i-99" });
    await new Promise((r) => setTimeout(r, 0));
    flush();

    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toBe("Create issue");
    expect(titleInput.value).toBe("");
    expect(prioritySelect.value).toBe("high");

    handle.unmount();
    form.dispose();
  });

  it("supports custom defineControls registries without losing field names, IDs, or accessibility", () => {
    const pulse = buildPulseModel();
    const def = pulse.form("issues", {
      name: "customControlsForm",
      mode: "create",
      fields: ["title", "priority", "done"],
    });
    const form = createForm(def);

    const controls = defineControls({
      string: (field, ctx) =>
        h.input({
          ...ctx.attrs,
          class: "custom-text-control",
          "data-custom-control": "string",
        } as any),
      enum: (field) =>
        h.div(
          { class: "segmented-enum", "data-custom-control": "enum" },
          ...field.options.map((opt) =>
            h.button(
              {
                type: "button",
                class: () => (field.value() === opt.value ? "seg active" : "seg"),
                "data-val": opt.value,
                onClick: () => field.set(opt.value),
              },
              opt.label,
            ),
          ),
        ),
      boolean: (field, ctx) =>
        h.input({
          ...ctx.attrs,
          type: "checkbox",
          class: "custom-toggle",
          "data-custom-control": "boolean",
        } as any),
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mount(container, () => h.formFor(form, { controls, submitLabel: "Save" }));

    const textEl = container.querySelector('input[data-custom-control="string"]') as HTMLInputElement;
    expect(textEl).toBeTruthy();
    expect(textEl.id).toBe(form.fields.title.id);
    expect(textEl.name).toBe("title");

    const highBtn = container.querySelector('.segmented-enum button[data-val="high"]') as HTMLButtonElement;
    expect(highBtn).toBeTruthy();
    highBtn.click();
    flush();
    expect(form.fields.priority.value()).toBe("high");
    expect(highBtn.className).toBe("seg active");

    const toggleEl = container.querySelector('input[data-custom-control="boolean"]') as HTMLInputElement;
    expect(toggleEl).toBeTruthy();
    toggleEl.checked = true;
    toggleEl.dispatchEvent(new Event("change", { bubbles: true }));
    expect(form.fields.done.value()).toBe(true);

    handle.unmount();
    form.dispose();
  });

  it("renders h.formFor cleanly via renderToHtml SSR with hidden context inputs and distinct IDs for two copies on one page", () => {
    const pulse = buildPulseModel();
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: {
        title: { label: "Issue title", placeholder: "Title…" },
        description: true,
        priority: true,
      },
      context: ["projectId"],
    });

    const formA = createForm(quickCreate, {
      context: { projectId: "p-alpha" },
      initial: { title: "Alpha draft", description: "Body A", priority: "high" },
    });
    const formB = createForm(quickCreate, {
      context: { projectId: "p-beta" },
      initial: { title: "Beta draft", description: "Body B", priority: "low" },
    });

    const html = renderToHtml(() =>
      h.div(
        h.formFor(formA, { submitLabel: "Create A" }),
        h.formFor(formB, { submitLabel: "Create B" }),
      ),
    );

    // Distinct IDs across both copies on the same SSR page
    expect(formA.id).not.toBe(formB.id);
    expect(formA.fields.title.id).not.toBe(formB.fields.title.id);
    expect(formA.fields.priority.id).not.toBe(formB.fields.priority.id);

    expect(html).toContain(`id="${formA.id}"`);
    expect(html).toContain(`id="${formB.id}"`);
    expect(html).toContain(`for="${formA.fields.title.id}"`);
    expect(html).toContain(`for="${formB.fields.title.id}"`);
    expect(html).toContain(`id="${formA.fields.title.id}"`);
    expect(html).toContain(`id="${formB.fields.title.id}"`);

    // Hidden context inputs, values, textarea body, selected option, and submit labels
    expect(html).toContain('type="hidden"');
    expect(html).toContain('name="projectId"');
    expect(html).toContain('value="p-alpha"');
    expect(html).toContain('value="p-beta"');
    expect(html).toContain('value="Alpha draft"');
    expect(html).toContain(">Body A</textarea>");
    expect(html).toContain('<option value="high" selected>High</option>');
    expect(html).toContain('<option value="low" selected>Low</option>');
    expect(html).toContain("Create A");
    expect(html).toContain("Create B");

    formA.dispose();
    formB.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. Follow-up 7 §8 — `h.filterBar`, `h.search`, `h.selectField`, `h.resetFilters`
// ---------------------------------------------------------------------------

describe("Follow-up 7 §8: h.filterBar, h.search, h.selectField, h.resetFilters", () => {
  const sampleIssues: IssueRow[] = [
    {
      id: "i-1",
      projectId: "p-1",
      key: "PUL-1",
      title: "Fix login redirect",
      description: "",
      priority: "high",
      status: "in_progress",
      done: false,
      estimate: 3,
      internalSecret: "s1",
    },
    {
      id: "i-2",
      projectId: "p-1",
      key: "PUL-2",
      title: "Update docs",
      description: "",
      priority: "low",
      status: "done",
      done: true,
      estimate: 1,
      internalSecret: "s2",
    },
    {
      id: "i-3",
      projectId: "p-1",
      key: "PUL-3",
      title: "Login audit",
      description: "",
      priority: "medium",
      status: "backlog",
      done: false,
      estimate: 2,
      internalSecret: "s3",
    },
  ];

  it("renders h.filterBar wired to createFilters(...) for search, select updates, live filtering, and reset", () => {
    const pulse = buildPulseModel();
    const issueFilters = pulse.filters("issues", {
      search: { fields: ["title", "key"], urlKey: "q", placeholder: "Search issues…" },
      status: { all: true },
      priority: { all: true },
    });
    const filters = createFilters(issueFilters);

    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = mount(container, () =>
      h.div(
        h.filterBar(filters, { class: "issues-filters", resetLabel: "Clear" }),
        h.span({ id: "match-count" }, () => {
          filters.state();
          return String(filters.filterRows(sampleIssues).length);
        }),
      ),
    );

    const bar = container.querySelector(".uivm-filter-bar.issues-filters") as HTMLDivElement;
    expect(bar).toBeTruthy();
    expect(bar.getAttribute("role")).toBe("search");

    const searchInput = bar.querySelector('input[type="search"]') as HTMLInputElement;
    const statusSelect = bar.querySelector('select[name="status"]') as HTMLSelectElement;
    const prioritySelect = bar.querySelector('select[name="priority"]') as HTMLSelectElement;
    const resetBtn = bar.querySelector("button.uivm-filter-reset") as HTMLButtonElement;

    expect(searchInput.placeholder).toBe("Search issues…");
    expect([...statusSelect.options].map((o) => o.value)).toEqual([
      "all",
      "backlog",
      "in_progress",
      "done",
    ]);
    expect([...prioritySelect.options].map((o) => o.value)).toEqual([
      "all",
      "low",
      "medium",
      "high",
    ]);
    expect(resetBtn.textContent).toBe("Clear");
    expect(resetBtn.disabled).toBe(true);
    expect(container.querySelector("#match-count")!.textContent).toBe("3");

    // Search for "login" -> matches 2 issues, enables reset button
    searchInput.value = "login";
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    flush();

    expect(filters.search.value()).toBe("login");
    expect(filters.filterRows(sampleIssues).map((r) => r.id)).toEqual(["i-1", "i-3"]);
    expect(container.querySelector("#match-count")!.textContent).toBe("2");
    expect(resetBtn.disabled).toBe(false);

    // Narrow priority to "high" -> matches 1 issue
    prioritySelect.value = "high";
    prioritySelect.dispatchEvent(new Event("change", { bubbles: true }));
    flush();

    expect(filters.priority.value()).toBe("high");
    expect(filters.filterRows(sampleIssues).map((r) => r.id)).toEqual(["i-1"]);
    expect(container.querySelector("#match-count")!.textContent).toBe("1");

    // Click reset -> clears search + priority back to defaults and disables reset button
    resetBtn.click();
    flush();

    expect(filters.search.value()).toBe("");
    expect(filters.priority.value()).toBe("all");
    expect(searchInput.value).toBe("");
    expect(prioritySelect.value).toBe("all");
    expect(container.querySelector("#match-count")!.textContent).toBe("3");
    expect(resetBtn.disabled).toBe(true);

    handle.unmount();
    filters.dispose();
  });

  it("supports composing h.search, h.selectField, and h.resetFilters individually and renders cleanly via renderToHtml SSR", () => {
    const pulse = buildPulseModel();
    const issueFilters = pulse.filters("issues", {
      search: { fields: ["title", "key"], urlKey: "q" },
      status: { all: true },
      priority: { all: true },
    });
    const filters = createFilters(issueFilters, {
      initial: { search: "login", status: "in_progress", priority: "high" },
    });

    const html = renderToHtml(() =>
      h.div(
        { class: "custom-filters" },
        h.search(filters.search, { placeholder: "Find issues…" }),
        h.selectField(filters.status),
        h.selectField(filters.priority),
        h.resetFilters(filters, "Reset all"),
      ),
    );

    expect(html).toContain('type="search"');
    expect(html).toContain('name="q"');
    expect(html).toContain('value="login"');
    expect(html).toContain('placeholder="Find issues…"');
    expect(html).toContain('<option value="in_progress" selected>In progress</option>');
    expect(html).toContain('<option value="high" selected>High</option>');
    expect(html).toContain("Reset all");
    expect(html).not.toContain("<button type=\"button\" class=\"uivm-filter-reset\" disabled>");

    // Also verify h.filterBar SSR output
    const barHtml = renderToHtml(() => h.filterBar(filters));
    expect(barHtml).toContain('class="uivm-filter-bar"');
    expect(barHtml).toContain('role="search"');
    expect(barHtml).toContain('value="login"');
    expect(barHtml).toContain('<option value="high" selected>High</option>');

    filters.dispose();
  });
});
