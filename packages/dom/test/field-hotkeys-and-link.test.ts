import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import {
  createMemoryHarness,
  createMemoryUrlAdapter,
  defineSurface,
  defineUrlState,
  defineView,
  eq,
  localSingleton,
  table,
  urlParam,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter } from "@doeixd/uivm-planner/router";
import {
  activeKeyedListCount,
  bindHotkeys,
  createDraft,
  createTxState,
  flush,
  h,
  mount,
  type BoundWriteHandleLike,
  type DraftTableLike,
} from "../src/index.js";
import { mountRouterOutlet, routerLink } from "../src/router.js";
import { renderToHtml } from "../src/ssr.js";

let root: HTMLDivElement;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  const warnings = warnSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" "));
  warnSpy.mockRestore();
  expect(warnings).toEqual([]);
});

describe("txState.field(...)", () => {
  interface Task {
    readonly id: string;
    readonly title: string;
    readonly points: number;
  }

  function makeTaskHarness(options?: {
    withSchema?: boolean;
    onSuccess?: (label?: string) => void;
  }) {
    const patches: Array<{ key: string; partial: Partial<Task> }> = [];
    const [row, setRow] = createSignal<Task>({ id: "t1", title: "Initial", points: 3 });

    const taskTable: DraftTableLike<Task> = {
      __ivmTable: {
        name: "tasks",
        keyColumn: "id",
        ...(options?.withSchema
          ? {
              schema: {
                "~standard": {
                  validate(val: unknown) {
                    const r = val as Task;
                    if (!Number.isFinite(r.points) || r.points < 0) {
                      return {
                        issues: [{ path: ["points"], message: "Points must be >= 0" }],
                      };
                    }
                    return { value: r };
                  },
                },
              },
            }
          : {}),
        rules: {
          title: (v: string) => {
            if (v.trim().length === 0) return "Title is required";
            if (v.length > 20) return "Title too long";
            return true;
          },
          points: (v: number) => {
            if (!Number.isFinite(v) || v > 100) return "Points must be <= 100";
            return true;
          },
        },
      },
    };

    const handle: BoundWriteHandleLike<Task, { readonly settled: Promise<void> }> = {
      table: taskTable,
      insert() {
        return { settled: Promise.resolve() };
      },
      patch(key, partial) {
        patches.push({ key, partial });
        setRow((prev) => ({ ...prev, ...partial }));
        return { settled: Promise.resolve() };
      },
    };

    const tx = createTxState({
      ...(options?.onSuccess ? { onSuccess: options.onSuccess } : {}),
    });

    return { tx, handle, row, setRow, patches };
  }

  it("handles default change trigger, trim, label forwarding, no-op skipping, and reactive value updates", async () => {
    const labels: Array<string | undefined> = [];
    const { tx, handle, row, setRow, patches } = makeTaskHarness({
      onSuccess: (label) => labels.push(label),
    });

    const m = mount(root, () =>
      h.input([
        ...tx.field(handle, row, "title", { trim: true, label: "rename-task" }),
      ]),
    );
    const input = root.querySelector("input")!;
    expect(input.getAttribute("name")).toBe("title");
    expect(input.value).toBe("Initial");
    expect(input.getAttribute("aria-invalid")).toBeNull();

    // No-op after trim ("  Initial  " -> "Initial") skips patch
    input.value = "  Initial  ";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(patches).toHaveLength(0);

    // Input event alone does not commit in default "change" mode
    input.value = "Drafting";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(patches).toHaveLength(0);

    // Change event trims and commits patch
    input.value = "  Ship it  ";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(patches).toEqual([{ key: "t1", partial: { title: "Ship it" } }]);
    await Promise.resolve();
    expect(labels).toEqual(["rename-task"]);

    // Reactive row update syncs back into input.value
    setRow({ id: "t1", title: "From server", points: 3 });
    flush();
    expect(input.value).toBe("From server");

    m.unmount();
  });

  it("supports parse option and skips Object.is no-op parsed values", () => {
    const { tx, handle, row, patches } = makeTaskHarness();

    const m = mount(root, () =>
      h.input([
        ...tx.field(handle, row, "points", {
          trim: true,
          parse: (raw) => Number(raw),
        }),
      ]),
    );
    const input = root.querySelector("input")!;
    expect(input.value).toBe("3");

    // " 3 " parses to 3 === current points -> no-op
    input.value = " 3 ";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(patches).toHaveLength(0);

    // "8" parses to 8 -> patches numeric 8
    input.value = "8";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(patches).toEqual([{ key: "t1", partial: { points: 8 } }]);

    m.unmount();
  });

  it("supports live input trigger and debounced input with automatic onCleanup cancellation", () => {
    vi.useFakeTimers();
    const { tx, handle, row, patches } = makeTaskHarness();

    // Immediate "input" mode (no debounce)
    const mImmediate = mount(root, () =>
      h.input([h.Class("live"), ...tx.field(handle, row, "title", { on: "input" })]),
    );
    const liveInput = root.querySelector(".live") as HTMLInputElement;
    liveInput.value = "Instant";
    liveInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(patches).toEqual([{ key: "t1", partial: { title: "Instant" } }]);
    mImmediate.unmount();

    // Debounced mode (auto-selects "input" when debounceMs > 0)
    const mDebounced = mount(root, () =>
      h.input([h.Class("debounced"), ...tx.field(handle, row, "title", { debounceMs: 150 })]),
    );
    const debInput = root.querySelector(".debounced") as HTMLInputElement;
    debInput.value = "A";
    debInput.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(100);
    debInput.value = "AB";
    debInput.dispatchEvent(new Event("input", { bubbles: true }));
    vi.advanceTimersByTime(100);
    expect(patches).toHaveLength(1); // still only the earlier immediate patch

    vi.advanceTimersByTime(50);
    expect(patches).toHaveLength(2);
    expect(patches[1]).toEqual({ key: "t1", partial: { title: "AB" } });

    // Unmounting before debounce fires cancels timer cleanly
    debInput.value = "Canceled";
    debInput.dispatchEvent(new Event("input", { bubbles: true }));
    mDebounced.unmount();
    vi.advanceTimersByTime(300);
    expect(patches).toHaveLength(2);
  });

  it("validates via table rules & Standard Schema, toggles aria-invalid reactively, and respects ariaInvalid: false", () => {
    const { tx, handle, row, patches } = makeTaskHarness({ withSchema: true });

    const m = mount(root, () =>
      h.div([], [
        h.input([h.Class("title-in"), ...tx.field(handle, row, "title", { trim: true })]),
        h.input([
          h.Class("points-in"),
          ...tx.field(handle, row, "points", { parse: (s) => Number(s) }),
        ]),
        h.input([
          h.Class("no-aria"),
          ...tx.field(handle, row, "title", { ariaInvalid: false }),
        ]),
      ]),
    );

    const titleIn = root.querySelector(".title-in") as HTMLInputElement;
    const pointsIn = root.querySelector(".points-in") as HTMLInputElement;
    const noAriaIn = root.querySelector(".no-aria") as HTMLInputElement;

    // Trigger rule error on title
    titleIn.value = "   ";
    titleIn.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(patches).toHaveLength(0);
    expect(tx.fieldError("title")).toBe("Title is required");
    expect(titleIn.getAttribute("aria-invalid")).toBe("true");
    expect(pointsIn.getAttribute("aria-invalid")).toBeNull();
    expect(noAriaIn.getAttribute("aria-invalid")).toBeNull();

    // Trigger Standard Schema error on points
    pointsIn.value = "-5";
    pointsIn.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(patches).toHaveLength(0);
    expect(tx.fieldError("points")).toBe("Points must be >= 0");
    expect(pointsIn.getAttribute("aria-invalid")).toBe("true");
    expect(titleIn.getAttribute("aria-invalid")).toBeNull();

    // Valid patch clears error and removes aria-invalid
    pointsIn.value = "12";
    pointsIn.dispatchEvent(new Event("change", { bubbles: true }));
    flush();
    expect(patches).toEqual([{ key: "t1", partial: { points: 12 } }]);
    expect(tx.fieldError("points")).toBeUndefined();
    expect(pointsIn.getAttribute("aria-invalid")).toBeNull();

    m.unmount();
  });

  it("renders cleanly in SSR via renderToHtml", () => {
    const { tx, handle, row } = makeTaskHarness();
    const cleanHtml = renderToHtml(() =>
      h.input([...tx.field(handle, row, "title")]),
    );
    expect(cleanHtml).toContain('name="title"');
    expect(cleanHtml).toContain('value="Initial"');
    expect(cleanHtml).not.toContain("aria-invalid");

    tx.setValidationIssues([{ path: "title", message: "Bad title" }]);
    const invalidHtml = renderToHtml(() =>
      h.input([...tx.field(handle, row, "title")]),
    );
    expect(invalidHtml).toContain('aria-invalid="true"');
  });
});

describe("bindHotkeys(...)", () => {
  const fire = (
    target: EventTarget,
    key: string,
    init: KeyboardEventInit = {},
  ): KeyboardEvent => {
    const ev = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    target.dispatchEvent(ev);
    return ev;
  };

  it("matches single combos, mod+k (meta/ctrl), symbols, Escape, ArrowDown, and uppercase G -> shift+g", () => {
    const calls: string[] = [];
    const dispose = bindHotkeys({
      "mod+k": () => calls.push("mod+k"),
      Escape: () => calls.push("esc"),
      "/": () => calls.push("slash"),
      "?": () => calls.push("help"),
      ArrowDown: () => calls.push("down"),
      G: () => calls.push("upper-G"),
      g: () => calls.push("lower-g"),
    });

    const e1 = fire(window, "k", { metaKey: true });
    expect(e1.defaultPrevented).toBe(true);
    fire(window, "k", { ctrlKey: true });
    fire(window, "k"); // missing mod -> ignored
    fire(window, "Escape");
    fire(window, "/");
    fire(window, "?", { shiftKey: true });
    fire(window, "?");
    fire(window, "ArrowDown");
    fire(window, "G", { shiftKey: true });
    fire(window, "G");
    fire(window, "g");

    expect(calls).toEqual([
      "mod+k",
      "mod+k",
      "esc",
      "slash",
      "help",
      "help",
      "down",
      "upper-G",
      "upper-G",
      "lower-g",
    ]);

    dispose();
    fire(window, "Escape");
    expect(calls).toHaveLength(10);
  });

  it("supports 2-key chords (g i, g o, g g), onChordChange, timeout, modifier tolerance, and fallback to single keys", () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const chordStates: Array<string | null> = [];

    const dispose = bindHotkeys(
      {
        "g i": () => calls.push("issues"),
        "g o": () => calls.push("overview"),
        "g g": () => calls.push("top"),
        Escape: () => calls.push("escape"),
      },
      {
        chordTimeoutMs: 500,
        onChordChange: (prefix) => chordStates.push(prefix),
      },
    );

    // g i
    fire(window, "g");
    expect(chordStates).toEqual(["g"]);
    fire(window, "i");
    expect(calls).toEqual(["issues"]);
    expect(chordStates).toEqual(["g", null]);

    // g g
    fire(window, "g");
    fire(window, "g");
    expect(calls).toEqual(["issues", "top"]);

    // Modifier keydown while waiting does not break chord
    fire(window, "g");
    fire(window, "Shift");
    fire(window, "o");
    expect(calls).toEqual(["issues", "top", "overview"]);

    // Non-matching second key cancels chord AND still runs matching single binding
    fire(window, "g");
    fire(window, "Escape");
    expect(calls).toEqual(["issues", "top", "overview", "escape"]);

    // Timeout clears pending chord
    chordStates.length = 0;
    fire(window, "g");
    expect(chordStates).toEqual(["g"]);
    vi.advanceTimersByTime(500);
    expect(chordStates).toEqual(["g", null]);
    fire(window, "i"); // chord expired -> does not fire
    expect(calls).toHaveLength(4);

    dispose();
  });

  it("filters input/textarea/select/contenteditable unless allowInInputs is enabled, and respects enabled/preventDefault", () => {
    const calls: string[] = [];
    let active = true;

    const dispose = bindHotkeys(
      {
        "/": () => calls.push("search"),
        "g i": () => calls.push("chord-issues"),
        Escape: { handler: () => calls.push("esc-any"), allowInInputs: true, preventDefault: false },
      },
      { enabled: () => active },
    );

    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    root.append(input, textarea, editable);

    // Inside inputs, normal bindings & chord prefixes are ignored
    fire(input, "/");
    fire(textarea, "g");
    fire(textarea, "i");
    fire(editable, "/");
    expect(calls).toEqual([]);

    // Per-binding allowInInputs: true fires inside input with preventDefault: false
    const escEv = fire(input, "Escape");
    expect(escEv.defaultPrevented).toBe(false);
    expect(calls).toEqual(["esc-any"]);

    // Global allowInInputs: true option
    const inputCalls: string[] = [];
    const disposeAll = bindHotkeys(
      { "mod+k": () => inputCalls.push("cmd") },
      { allowInInputs: true },
    );
    fire(input, "k", { metaKey: true });
    expect(inputCalls).toEqual(["cmd"]);

    // enabled() === false suppresses bindings
    active = false;
    fire(window, "Escape");
    expect(calls).toEqual(["esc-any"]);

    dispose();
    disposeAll();
  });

  it("handles allowRepeat and repeatIntervalMs throttling", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const defaultCalls: number[] = [];
    const throttledCalls: number[] = [];
    const unlimitedCalls: number[] = [];

    const dispose = bindHotkeys({
      j: () => defaultCalls.push(Date.now()),
      ArrowDown: { handler: () => throttledCalls.push(Date.now()), allowRepeat: true, repeatIntervalMs: 100 },
      ArrowUp: { handler: () => unlimitedCalls.push(Date.now()), allowRepeat: true },
    });

    // Default ignores repeats
    fire(window, "j", { repeat: false });
    fire(window, "j", { repeat: true });
    expect(defaultCalls).toHaveLength(1);

    // allowRepeat without interval fires every repeat
    fire(window, "ArrowUp", { repeat: false });
    fire(window, "ArrowUp", { repeat: true });
    fire(window, "ArrowUp", { repeat: true });
    expect(unlimitedCalls).toHaveLength(3);

    // repeatIntervalMs throttles repeats
    fire(window, "ArrowDown", { repeat: false }); // t=1000
    vi.advanceTimersByTime(50);
    fire(window, "ArrowDown", { repeat: true }); // t=1050 -> throttled
    vi.advanceTimersByTime(50);
    fire(window, "ArrowDown", { repeat: true }); // t=1100 -> allowed
    vi.advanceTimersByTime(40);
    fire(window, "ArrowDown", { repeat: true }); // t=1140 -> throttled
    vi.advanceTimersByTime(60);
    fire(window, "ArrowDown", { repeat: true }); // t=1200 -> allowed
    expect(throttledCalls).toEqual([1000, 1100, 1200]);

    dispose();
  });

  it("auto-disposes via Solid onCleanup on unmount and is SSR-safe", () => {
    const calls: string[] = [];
    const m = mount(root, () => {
      bindHotkeys({ k: () => calls.push("k") });
      return h.div([], ["mounted"]);
    });

    fire(window, "k");
    expect(calls).toEqual(["k"]);

    m.unmount();
    fire(window, "k");
    expect(calls).toEqual(["k"]);

    // SSR-safe: returns no-op during renderToHtml
    const html = renderToHtml(() => {
      const stop = bindHotkeys({ k: () => calls.push("ssr") });
      stop();
      return h.div([], ["ssr-ok"]);
    });
    expect(html).toBe("<div>ssr-ok</div>");
  });
});

describe("reactive routerLink(router, id, () => params, () => query, options)", () => {
  interface Project {
    id: string;
    name: string;
  }
  interface Issue {
    id: string;
    projectId: string;
    title: string;
  }

  it("reactively updates href, activeClass, click navigation, and hover/focus prefetch as params & query change", async () => {
    const projects = table<Project>("projects", { key: "id" });
    const issues = table<Issue>("issues", { key: "id" });
    const route = localSingleton("route", {
      page: "overview",
      projectId: "p1",
      issueId: "",
    });

    const projectIssues = defineView({
      name: "rlProjectIssues",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title })),
    });

    const OverviewSurface = defineSurface({}, () => h.div([h.Class("overview")], ["Overview"]));
    const IssuesSurface = defineSurface({ views: { issues: projectIssues } }, (req) =>
      h.div([h.Class("issues")], [
        h.list(req.views.issues, {
          tag: "ul",
          render: (entry, id) =>
            h.li([h.Attr("data-id", id)], [
              h.matchEntry(entry, { onSuccess: (i) => h.text(() => i().title) }),
            ]),
        }),
      ]),
    );

    const filterQuery = { filter: urlParam.enum(["all", "open"] as const, "all") } as const;
    const filters = localSingleton("filters", { filter: "all" as "all" | "open" });
    const filtersUrl = defineUrlState(filters, { query: filterQuery, history: "replace" });

    const routes = [
      defineRoute({ id: "overview", path: "/", surface: OverviewSurface }),
      defineRoute({
        id: "issues",
        path: "/projects/:projectId/issues",
        query: filterQuery,
        surface: IssuesSurface,
      }),
    ] as const;

    const routerDef = defineRouter({
      routes,
      routeTable: route,
      queryTables: [filtersUrl],
      cache: { parkMs: 0, maxParked: 0, prefetchTtlMs: 5_000, restoreScroll: false },
    });

    const harness = createMemoryHarness({
      views: [projectIssues],
      tables: [projects, issues],
      localTables: [route, filters],
      initialData: {
        projects: [
          { id: "p1", name: "Alpha" },
          { id: "p2", name: "Beta" },
        ],
        issues: [
          { id: "i1", projectId: "p1", title: "Alpha bug" },
          { id: "i2", projectId: "p2", title: "Beta bug" },
        ],
      },
    });

    const adapter = createMemoryUrlAdapter("/projects/p1/issues");
    const router = routerDef.createClientRouter(harness.client, { adapter });

    // Compile-time type checks for both static and reactive routerLink overloads
    if (false as boolean) {
      routerLink(router, "issues", { projectId: "p1" });
      routerLink(router, "issues", () => ({ projectId: "p1" }), () => ({ filter: "open" }));
      // @ts-expect-error missing required `projectId` in reactive params
      routerLink(router, "issues", () => ({}));
      // @ts-expect-error invalid query enum value in reactive query
      routerLink(router, "issues", () => ({ projectId: "p1" }), () => ({ filter: "closed" }));
    }

    const prefetchedUrls: string[] = [];
    const origPrefetchUrl = router.prefetchUrl.bind(router);
    const trackedRouter = Object.assign(Object.create(Object.getPrototypeOf(router)), router, {
      prefetchUrl(url: string) {
        prefetchedUrls.push(url);
        return origPrefetchUrl(url);
      },
    }) as typeof router;

    const [targetProject, setTargetProject] = createSignal("p1");
    const [targetFilter, setTargetFilter] = createSignal<"all" | "open">("all");
    const outletEl = document.createElement("div");

    const m = mount(root, () => {
      mountRouterOutlet(outletEl, trackedRouter);
      return h.div([], [
        h.a(
          [
            h.Class("dyn-link"),
            ...routerLink(
              trackedRouter,
              "issues",
              () => ({ projectId: targetProject() }),
              () => ({ filter: targetFilter() }),
              { activeClass: "is-active" },
            ),
          ],
          ["Dynamic Issues"],
        ),
        h.a(
          [
            h.Class("router-param-link"),
            ...routerLink(
              trackedRouter,
              "issues",
              () => ({ projectId: trackedRouter.params().projectId ?? "p1" }),
              undefined,
              { activeClass: "is-current" },
            ),
          ],
          ["Current Project Issues"],
        ),
        outletEl,
      ]);
    });
    await harness.flush();

    const dynLink = root.querySelector(".dyn-link") as HTMLAnchorElement;
    const routerParamLink = root.querySelector(".router-param-link") as HTMLAnchorElement;

    // Initial state: on `/projects/p1/issues`, targetProject = "p1", filter = "all" (default omitted)
    expect(dynLink.getAttribute("href")).toBe("/projects/p1/issues");
    expect(dynLink.classList.contains("is-active")).toBe(true);
    expect(routerParamLink.getAttribute("href")).toBe("/projects/p1/issues");
    expect(routerParamLink.classList.contains("is-current")).toBe(true);

    // Update reactive params & query -> href updates AND activeClass turns off because router is still on p1!
    setTargetProject("p2");
    setTargetFilter("open");
    flush();
    expect(dynLink.getAttribute("href")).toBe("/projects/p2/issues?filter=open");
    expect(dynLink.classList.contains("is-active")).toBe(false);

    // Hover & focus prefetch use the CURRENT resolved href (`/projects/p2/issues?filter=open`)
    dynLink.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    dynLink.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
    expect(prefetchedUrls).toEqual([
      "/projects/p2/issues?filter=open",
      "/projects/p2/issues?filter=open",
    ]);

    // Click navigates to current resolved params & query (`/projects/p2/issues?filter=open`)
    dynLink.click();
    flush();
    await harness.flush();
    expect(adapter.getUrl()).toBe("/projects/p2/issues?filter=open");
    // Programmatic routerLink navigation MUST also sync `queryTables` singletons immediately!
    expect(harness.client.singleton(filters).get().filter).toBe("open");
    expect(router.query().filter).toBe("open");
    expect(dynLink.classList.contains("is-active")).toBe(true);
    expect(root.querySelector('[data-id="i2"]')?.textContent).toBe("Beta bug");

    // Reverse direction: writing to `queryTables` singleton MUST also update `router.query()` & `router.current().url`!
    harness.client.singleton(filters).set({ filter: "all" });
    flush();
    expect(adapter.getUrl()).toBe("/projects/p2/issues");
    expect(router.query().filter).toBe("all");
    expect(router.current().url).toBe("/projects/p2/issues");

    // And setting back via singleton then navigating to clean URL does NOT false-skip!
    harness.client.singleton(filters).set({ filter: "open" });
    flush();
    expect(adapter.getUrl()).toBe("/projects/p2/issues?filter=open");
    router.navigate("issues", { projectId: "p2" });
    flush();
    expect(adapter.getUrl()).toBe("/projects/p2/issues");
    expect(harness.client.singleton(filters).get().filter).toBe("all");

    // Link reading `router.params()` also updated reactively to p2!
    expect(routerParamLink.getAttribute("href")).toBe("/projects/p2/issues");
    expect(routerParamLink.classList.contains("is-current")).toBe(true);

    // Navigating away to `/` clears activeClass on both links
    router.navigate("overview");
    flush();
    await harness.flush();
    expect(dynLink.classList.contains("is-active")).toBe(false);
    expect(routerParamLink.classList.contains("is-current")).toBe(false);

    m.unmount();
    router.dispose();
    await harness.dispose();
    expect(activeKeyedListCount()).toBe(0);
    expect(harness.server.stats().activeCuts).toBe(0);
  });

  it("draft.formAttrs syncs autofilled/unfired FormData input values into draft state on submit", () => {
    const [state, setState] = createSignal({ title: "", author: "Ada" });
    const singleton = Object.assign(() => state(), {
      get: () => state(),
      set: (partial: Partial<{ title: string; author: string }>) =>
        setState((prev) => ({ ...prev, ...partial })),
      subscribe: () => () => {},
    });
    let submitted: { title: string; author: string } | undefined;

    const m = mount(root, () => {
      const draft = createDraft(singleton);
      return h.form(
        [
          ...draft.formAttrs("/api/uivm/form/test", () => {
            submitted = { ...draft() };
          }),
        ],
        [
          h.input([h.Type("text"), ...draft.field("title")]),
          h.input([h.Type("text"), ...draft.field("author")]),
        ],
      );
    });
    flush();

    const form = root.querySelector("form") as HTMLFormElement;
    const titleInput = form.querySelector('input[name="title"]') as HTMLInputElement;
    // Set DOM value directly WITHOUT dispatching an `input` event (simulating autofill or test fill)
    titleInput.value = "Autofilled title";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    expect(submitted).toEqual({ title: "Autofilled title", author: "Ada" });
    m.unmount();
  });

  it("<select> applies initial Value / bindSelect AFTER appending <option> children so non-first option is selected", () => {
    const [prio, setPrio] = createSignal<"low" | "medium" | "high">("high");
    let refChildCount = 0;

    const m = mount(root, () =>
      h.div([], [
        h.select(
          [
            h.Class("static-select"),
            h.Value("medium"),
            h.Ref((el) => {
              refChildCount = el.children.length;
            }),
          ],
          [
            h.option([h.Value("low")], ["Low"]),
            h.option([h.Value("medium")], ["Medium"]),
            h.option([h.Value("high")], ["High"]),
          ],
        ),
        h.select(
          [h.Class("bound-select"), ...h.bindSelect(prio, (v) => setPrio(v))],
          [
            h.option([h.Value("low")], ["Low"]),
            h.option([h.Value("medium")], ["Medium"]),
            h.option([h.Value("high")], ["High"]),
          ],
        ),
      ]),
    );
    flush();

    const staticSel = root.querySelector(".static-select") as HTMLSelectElement;
    const boundSel = root.querySelector(".bound-select") as HTMLSelectElement;
    expect(staticSel.value).toBe("medium");
    expect(boundSel.value).toBe("high");
    expect(refChildCount).toBe(3);

    m.unmount();
  });
});
