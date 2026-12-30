// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createErrorBoundary, createRoot, createSignal, flush } from "solid-js";
import { AsyncResult, type Delta, type Entry, type LiveStream } from "@doeixd/uivm-core";
import {
  _$insert,
  _$prepareHydrate,
  _$spread,
  _$ssr,
  _$ssrChild,
  delegateEvent,
  createDialog,
  createDraft,
  createHtmlTemplate,
  createTemplate,
  createTxState,
  h,
  hydrate,
  mount,
  serializeSsrChild,
} from "../src/index.js";
import { withDetachedDelegationRoot, SSR_FLAG, SSR_STRING_MODE, SVG_NS } from "../src/template-runtime.js";
import {
  adaptMountedView,
  createSolidForm,
  resetSolidFormIdScope,
  useSurface,
  useView,
  type SolidMountedViewLike,
  type SolidUivmClientLike,
} from "../src/solid.js";
import { decodeContractQuery, syncSolidRouterState } from "../src/solid-router.js";
import { mountRouterOutlet, type RouterLike, type RouterMatchLike } from "../src/router.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

interface MockStream<Row> extends LiveStream<Row, unknown> {
  emit(deltas: readonly Delta<Row, unknown>[]): void;
  setRow(key: string, entry: Entry<Row, unknown>): void;
  deleteRow(key: string): void;
}

const ZERO_CLK = { serverLsn: 0n, clientSeq: 0 } as const;

function makeMockStream<Row>(initial: Record<string, Row> = {}): MockStream<Row> {
  const map = new Map<string, Entry<Row, unknown>>();
  for (const [k, v] of Object.entries(initial)) {
    map.set(k, AsyncResult.success(v, { waiting: false }) as Entry<Row, unknown>);
  }
  const subs = new Set<(deltas: readonly Delta<Row, unknown>[]) => void>();
  let ver = 0;
  const emit = (deltas: readonly Delta<Row, unknown>[]) => {
    for (const fn of [...subs]) fn(deltas);
  };
  return {
    keys: () => [...map.keys()],
    get: (k) => map.get(k),
    entries: () => new Map(map),
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    orderVersion: () => ver,
    dispose() {
      subs.clear();
    },
    emit,
    setRow(key, entry) {
      if (!map.has(key)) ver++;
      map.set(key, entry);
      emit([{ path: [key], value: entry, weight: 1, clock: ZERO_CLK }]);
    },
    deleteRow(key) {
      map.delete(key);
      ver++;
      emit([{ path: [key], value: AsyncResult.initial(false) as Entry<Row, unknown>, weight: -1, clock: ZERO_CLK }]);
    },
  };
}

interface MockLoading {
  get(): boolean;
  subscribe(fn: (v: boolean) => void): () => void;
  set(v: boolean): void;
  readonly listenerCount: number;
  readonly listeners: Set<(v: boolean) => void>;
}

function makeMockLoading(init = false): MockLoading {
  let val = init;
  const listeners = new Set<(v: boolean) => void>();
  return {
    get: () => val,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    set(next) {
      val = next;
      for (const fn of [...listeners]) fn(next);
    },
    get listenerCount() {
      return listeners.size;
    },
    listeners,
  };
}

function makeMountedView<Row>(
  initial: Record<string, Row> = {},
  initialLoading = false,
  paramsObj: Record<string, unknown> = {},
) {
  const rows = makeMockStream<Row>(initial);
  const loading = makeMockLoading(initialLoading);
  let curParams: Readonly<Record<string, unknown>> = { ...paramsObj };
  let disposed = false;
  let updateParamsHook: ((next: Readonly<Record<string, unknown>>) => void) | undefined;

  const mounted: SolidMountedViewLike<Row> & {
    readonly stream: MockStream<Row>;
    readonly loadingCtrl: MockLoading;
    readonly isDisposed: boolean;
    onUpdateParams(fn: (next: Readonly<Record<string, unknown>>) => void): void;
  } = {
    rows,
    one: {
      get: () => {
        const k = rows.keys()[0];
        return k !== undefined ? rows.get(k) : undefined;
      },
      subscribe: (fn) => rows.subscribe(() => {
        const k = rows.keys()[0];
        fn(k !== undefined ? rows.get(k) : undefined);
      }),
    },
    loading,
    params: () => curParams,
    updateParams(next) {
      curParams = next;
      updateParamsHook?.(next);
    },
    dispose() {
      disposed = true;
    },
    stream: rows,
    loadingCtrl: loading,
    get isDisposed() {
      return disposed;
    },
    onUpdateParams(fn) {
      updateParamsHook = fn;
    },
  };
  return mounted;
}

function makeMockClient<Row = { id: string; title: string }>(
  factory: (view: any, params?: Readonly<Record<string, unknown>>) => ReturnType<typeof makeMountedView<Row>>,
) {
  const mounts: Array<{ view: any; params?: Readonly<Record<string, unknown>>; mounted: ReturnType<typeof makeMountedView<Row>> }> = [];
  const disposeCallbacks = new Set<() => void>();
  const client: SolidUivmClientLike & {
    readonly mounts: typeof mounts;
    dispose(): void;
  } = {
    mount(view, opts) {
      const mounted = factory(view, opts?.params);
      mounts.push({ view, params: opts?.params, mounted });
      return mounted;
    },
    park(mounted, opts) {
      if (!opts?.ttlMs || opts.ttlMs <= 0) mounted.dispose();
    },
    onDispose(fn) {
      disposeCallbacks.add(fn);
      return () => disposeCallbacks.delete(fn);
    },
    dispose() {
      for (const fn of [...disposeCallbacks]) fn();
    },
    mounts,
  };
  return client;
}

function makeSingleton<State extends object>(initial: State) {
  let state: State = { ...initial };
  const subs = new Set<(next: Readonly<State>) => void>();
  const notify = () => {
    for (const fn of [...subs]) fn(state);
  };
  const fn: any = () => state;
  fn.get = () => state;
  fn.set = (partial: Partial<State>) => {
    state = { ...state, ...partial };
    notify();
  };
  fn.replace = (next: State) => {
    state = { ...next };
    notify();
  };
  fn.subscribe = (l: (next: Readonly<State>) => void) => {
    subs.add(l);
    return () => subs.delete(l);
  };
  return fn as {
    (): Readonly<State>;
    get(): Readonly<State>;
    set(partial: Partial<State>): void;
    replace(next: State): void;
    subscribe(fn: (next: Readonly<State>) => void): () => void;
  };
}

// ---------------------------------------------------------------------------
// 1. Solid 2 Adapter & Solid Router fixes
// ---------------------------------------------------------------------------

describe("Solid 2 Adapter & Solid Router fixes (P0-02, P0-04, P1-17..P2-26)", () => {
  it("P0-02: resolves accessor-valued params before cut sharing, distinguishes explicit undefined vs omitted, and bypasses sharing for non-canonicalizable params", () => {
    const client = makeMockClient((_v, p) => makeMountedView({ r1: { id: "r1", title: String(p?.pid ?? "none") } }, false, p as any));
    const viewDef = { name: "issues" };

    const [pid, setPid] = createSignal("A");
    let v1!: ReturnType<typeof useView<{ id: string; title: string }>>;
    let v2!: ReturnType<typeof useView<{ id: string; title: string }>>;
    let dispose!: () => void;

    createRoot((d) => {
      dispose = d;
      v1 = useView(viewDef, { client, params: { pid }, parkMs: 0 });
      v2 = useView(viewDef, { client, params: { pid: "A" }, parkMs: 0 });
    });
    flush();

    // Accessor-valued { pid: () => "A" } shares the SAME cut as { pid: "A" }
    expect(client.mounts.length).toBe(1);
    expect(v1.rows()[0]?.title).toBe("A");
    expect(v2.rows()[0]?.title).toBe("A");

    // Changing the inner accessor reactively rebinds v1 without affecting v2
    setPid("B");
    flush();
    expect(client.mounts.length).toBe(2);
    expect(v1.rows()[0]?.title).toBe("B");
    expect(v2.rows()[0]?.title).toBe("A");

    dispose();

    createRoot((d) => {
      // Explicit { pid: undefined } vs omitted {} produce distinct pool keys
      useView(viewDef, { client, params: { pid: undefined }, parkMs: 0 });
      useView(viewDef, { client, params: {}, parkMs: 0 });
      expect(client.mounts.length).toBe(4);

      // Non-canonicalizable params (Symbol / circular / Map) bypass pool sharing
      const sym = Symbol("tok");
      useView(viewDef, { client, params: { token: sym }, parkMs: 0 });
      useView(viewDef, { client, params: { token: sym }, parkMs: 0 });
      expect(client.mounts.length).toBe(6);

      const cyc: Record<string, unknown> = { a: 1 };
      cyc.self = cyc;
      useView(viewDef, { client, params: cyc, parkMs: 0 });
      useView(viewDef, { client, params: cyc, parkMs: 0 });
      expect(client.mounts.length).toBe(8);

      d();
    });
  });

  it("P0-04: bindContractAction enforces bound param precedence, runs Standard Schema validation, and unwraps composed CommandInvocation chains", async () => {
    const client = makeMockClient(() => makeMountedView());
    const executed: Array<Record<string, unknown>> = [];

    const innerCmd = {
      name: "innerCreate",
      inputSchema: {
        "~standard": {
          validate(v: any) {
            if (!v || typeof v.title !== "string" || v.title.trim().length < 3) {
              return { issues: [{ path: ["title"], message: "Title too short" }] };
            }
            return { value: { ...v, title: v.title.trim() } };
          },
        },
      },
      __exec(input: Record<string, unknown>) {
        executed.push(input);
        return { ok: true, input };
      },
    };

    function createIssue() {}
    const outerCmd: any = Object.assign(createIssue, {
      bound: { projectId: "proj-bound" },
      __exec(input: Record<string, unknown>) {
        return { command: innerCmd, input };
      },
    });

    const contract = {
      path: "/projects/:projectId",
      routeId: "project",
      toSurface: () => ({
        requires: {},
        resolve: () => ({ req: {}, dispose() {} }),
      }),
      resolveContract: async () => ({
        actions: { create: outerCmd },
      }),
    };

    let s!: ReturnType<typeof useSurface>;
    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      s = useSurface(contract, { client });
    });
    await Promise.resolve();
    await Promise.resolve();
    flush();

    // Validation rejects invalid title
    expect(() => s.actions.create({ title: "ab", projectId: "proj-attacker" })).toThrow(/Title too short/);
    expect(executed.length).toBe(0);

    // Bound param overrides caller-supplied projectId, schema trims title, and composed innerCmd executes
    const result = s.actions.create({ title: "  Ship it  ", projectId: "proj-attacker" });
    expect(result).toEqual({ ok: true, input: { title: "Ship it", projectId: "proj-bound" } });
    expect(executed).toEqual([{ title: "Ship it", projectId: "proj-bound" }]);

    // Also delegates to client.bindCommand when present
    const bindSpy = vi.fn((cmd: any) => (inp: any) => ({ delegated: cmd.name, inp }));
    const clientWithBind: SolidUivmClientLike = { ...client, bindCommand: bindSpy };
    let s2!: ReturnType<typeof useSurface>;
    let dispose2!: () => void;
    createRoot((d) => {
      dispose2 = d;
      s2 = useSurface(contract, { client: clientWithBind });
    });
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(s2.actions.create({ x: 1 })).toEqual({ delegated: "createIssue", inp: { x: 1 } });
    expect(bindSpy).toHaveBeenCalledTimes(1);

    dispose2();
    dispose();
  });

  it("P1-17: stale settlement callback under keepPreviousData does not cancel newer generation subscription", () => {
    // Custom loading observable that queues a stale callback after a newer generation starts
    const pendingCallbacks: Array<(flag: boolean) => void> = [];
    const mountsByPid = new Map<string, ReturnType<typeof makeMountedView<{ id: string }>>>();

    const client = makeMockClient((_v, p) => {
      const pid = String(p?.pid ?? "A");
      const m = makeMountedView<{ id: string }>(
        pid === "A" ? { a1: { id: "a1" } } : {},
        pid !== "A",
        p as any,
      );
      if (pid === "B") {
        // Override loading.subscribe so B fires a queued callback even after unsubscribe
        const origSub = m.loadingCtrl.subscribe;
        m.loading = {
          get: () => m.loadingCtrl.get(),
          subscribe(fn) {
            pendingCallbacks.push(fn);
            return origSub(fn);
          },
        };
      }
      mountsByPid.set(pid, m);
      return m;
    });

    const [pid, setPid] = createSignal("A");
    let v!: ReturnType<typeof useView<{ id: string }>>;
    let dispose!: () => void;

    createRoot((d) => {
      dispose = d;
      v = useView({ name: "list" }, { client, params: () => ({ pid: pid() }), keepPreviousData: true, parkMs: 0 });
    });
    flush();
    expect(v.ready()).toBe(true);
    expect(v.rows()).toEqual([{ id: "a1" }]);

    // Switch A -> B (B is loading, so B becomes pendingEntry)
    setPid("B");
    flush();
    expect(v.refreshing()).toBe(true);
    expect(v.rows()).toEqual([{ id: "a1" }]);

    // Switch B -> C before B settles (C is now pendingEntry at generation 3)
    setPid("C");
    flush();
    const mountC = mountsByPid.get("C")!;
    // 1 listener from C's incremental view store + 1 from pending settlement watcher
    expect(mountC.loadingCtrl.listenerCount).toBe(2);

    // Fire B's stale queued callback — MUST NOT unsubscribe C's settlement watcher!
    for (const staleCb of pendingCallbacks) staleCb(false);
    expect(mountC.loadingCtrl.listenerCount).toBe(2);

    // Now settle C — view MUST switch to C cleanly!
    mountC.stream.setRow("c1", AsyncResult.success({ id: "c1" }, { waiting: false }) as any);
    mountC.loadingCtrl.set(false);
    flush();
    expect(v.refreshing()).toBe(false);
    expect(v.rows()).toEqual([{ id: "c1" }]);

    dispose();
  });

  it("P1-18: maintains synchronous loading/ready state across same-tick imperative transitions under Solid 2.0.6 batching", () => {
    const m = makeMountedView<{ id: string }>({}, true);
    const client = makeMockClient(() => m);

    createRoot((dispose) => {
      const v = useView({ name: "batched" }, { client, parkMs: 0 });
      flush();
      expect(v.ready()).toBe(false);

      // Flip loading -> false AND insert row in the exact same synchronous tick without flushing in between
      m.loadingCtrl.set(false);
      m.stream.setRow("r1", AsyncResult.success({ id: "r1" }, { waiting: false }) as any);
      flush();

      expect(v.ready()).toBe(true);
      expect(v.count()).toBe(1);
      expect(v.rows()).toEqual([{ id: "r1" }]);

      dispose();
    });
  });

  it("rejects queued and subsequent actions after a contract fails and reconciles alias modes", async () => {
    const save = vi.fn();
    const client = makeMockClient(v => makeMountedView({ row: { id: "row", title: v.name } }, false));
    const [id, change] = createSignal("A");
    const contract = {
      path: "/:id",
      toSurface: () => ({ requires: { views: { list: { name: "initial" } } } }),
      async resolveContract({ params }: any) {
        if (params.id === "B") throw new Error("failed");
        return {
          views: { list: { view: { name: params.id }, modifiers: { scheduling: params.id } } },
          actions: { save },
        };
      },
    };
    let surface: any;
    const dispose = createRoot(d => {
      surface = useSurface(contract as any, { client, params: () => ({ id: id() }) });
      return d;
    });
    flush();
    await Promise.resolve();
    flush();
    expect(surface.views.list.rows()[0].title).toBe("A");
    change("B");
    flush();
    await expect(surface.actions.save()).rejects.toThrow("failed");
    await expect(surface.actions.save()).rejects.toThrow("failed");
    expect(save).not.toHaveBeenCalled();
    for (const mode of ["lazy", "preloadOnly", "C"]) {
      change(mode);
      flush();
      await Promise.resolve();
      flush();
      expect(surface.views.list?.rows()[0].title).toBe(mode === "C" ? "C" : undefined);
    }
    dispose();
  });

  it("P1-19: useSurface(contract) re-resolves contract views & actions reactively on param change and ignores stale out-of-order resolutions", async () => {
    const client = makeMockClient((_v, p) =>
      makeMountedView({ row: { id: "row", title: String(p?.projectId ?? p?.resolvedFor ?? "init") } }, false, p as any),
    );

    const resolvers = new Map<string, { resolve: (val: any) => void; signal?: AbortSignal }>();
    const actionCalls: string[] = [];

    const contract = {
      path: "/projects/:projectId",
      routeId: "project",
      toSurface: () => ({
        requires: { views: { issues: { name: "issues" } } },
        resolve: () => ({ req: { views: {} }, dispose() {} }),
      }),
      resolveContract({ params, signal }: { params: Readonly<Record<string, string>>; signal?: AbortSignal }) {
        return new Promise((resolve) => {
          resolvers.set(params.projectId!, { resolve, signal });
        });
      },
    };

    const [pid, setPid] = createSignal("A");
    let s!: ReturnType<typeof useSurface>;
    let dispose!: () => void;

    createRoot((d) => {
      dispose = d;
      s = useSurface(contract, { client, params: () => ({ projectId: pid() }), parkMs: 0 });
    });
    flush();

    // Switch A -> B BEFORE A resolves
    setPid("B");
    flush();

    expect(resolvers.get("A")?.signal?.aborted).toBe(true);
    expect(resolvers.get("B")?.signal?.aborted).toBe(false);

    // Resolve B first, then resolve stale A out-of-order
    resolvers.get("B")!.resolve({
      views: { issues: { name: "issues", params: { resolvedFor: "B" } } },
      actions: { save: () => actionCalls.push("B") },
    });
    await Promise.resolve();
    flush();

    resolvers.get("A")!.resolve({
      views: { issues: { name: "issues", params: { resolvedFor: "A-STALE" } } },
      actions: { save: () => actionCalls.push("A-STALE") },
    });
    await Promise.resolve();
    flush();

    // Must hold B's view & B's action, never stale A!
    expect(s.views.issues.rows()[0]?.title).toBe("B");
    await s.actions.save();
    expect(actionCalls).toEqual(["B"]);

    dispose();
  });

  it("P1-20: failed reactive useSurface rebinding releases newly acquired shared mounts with zero leak and does not commit failed param key", () => {
    let shouldFail = false;
    const acquired: Array<ReturnType<typeof makeMountedView>> = [];
    const client = makeMockClient((_v, p) => {
      const m = makeMountedView({ r1: { id: "r1", title: String(p?.pid ?? "") } }, false, p as any);
      acquired.push(m);
      return m;
    });

    const surface = {
      requires: { values: { summary: {} } },
      resolve(c: any) {
        const m = c.mount({ name: "items" });
        if (shouldFail) throw new Error("boom-rebind");
        return {
          req: {
            values: {
              summary: () => m.rows.get("r1")?.value?.title ?? "",
            },
          },
          dispose() {},
        };
      },
    };

    const [pid, setPid] = createSignal("A");
    let s!: ReturnType<typeof useSurface>;
    let dispose!: () => void;
    const caughtErrors: unknown[] = [];

    createRoot((d) => {
      dispose = d;
      createErrorBoundary(
        () => {
          s = useSurface(surface, { client, params: () => ({ pid: pid() }), parkMs: 0 });
          return null;
        },
        (err) => {
          caughtErrors.push(err);
          return null;
        },
      )();
    });
    flush();
    expect(s.values.summary()).toBe("A");
    expect(acquired.length).toBe(1);
    expect(acquired[0]!.isDisposed).toBe(false);

    // Trigger failing rebind to "B" — newly acquired mount for B must be released cleanly
    shouldFail = true;
    setPid("B");
    flush();
    expect(caughtErrors.length).toBe(1);
    expect(acquired.length).toBe(2);
    expect(acquired[1]!.isDisposed).toBe(true);
    // Old A mount remains live and value remains "A"
    expect(acquired[0]!.isDisposed).toBe(false);
    expect(s.values.summary()).toBe("A");

    dispose();
  });

  it("P1-21: disposed standalone createSolidForm cannot overwrite newer form's shared draft when async submit settles", async () => {
    const sharedDraft = makeSingleton({ title: "initial" });
    let resolveSubmit!: () => void;
    const formDef: any = {
      __uivmModelForm: true,
      name: "issueForm",
      action: "/issues",
      method: "post",
      fieldNames: ["title"],
      fields: { title: { name: "title", label: "Title", control: "text", required: false, options: [] } },
      context: [],
      initialValues: { title: "" },
      validate: (v: any) => ({ ok: true, value: v, issues: [], fieldErrors: {} }),
      resetOnSuccess: true,
    };

    let disposeForm1!: () => void;
    let f1!: ReturnType<typeof createSolidForm>;
    createRoot((d1) => {
      disposeForm1 = d1;
      f1 = createSolidForm(formDef, {
        draft: sharedDraft,
        submit: () =>
          new Promise<void>((resolve) => {
            resolveSubmit = resolve;
          }),
      });
    });
    f1.fields.title!.set("from-form-1");
    const submitPromise = f1.submit();

    // Dispose form 1 while its async submit is still in flight
    disposeForm1();

    // Mount form 2 sharing the same draft and type new content
    let disposeForm2!: () => void;
    let f2!: ReturnType<typeof createSolidForm>;
    createRoot((d2) => {
      disposeForm2 = d2;
      f2 = createSolidForm(formDef, { draft: sharedDraft, submit: () => {} });
    });
    f2.fields.title!.set("from-form-2");

    // Now resolve form 1's stale submit — MUST NOT reset or clobber form 2's draft!
    resolveSubmit();
    await submitPromise;
    expect(sharedDraft.get().title).toBe("from-form-2");

    disposeForm2();
  });

  it("P1-22: adaptMountedView.retry() subscribes before updateParams, handles synchronous settlement, and disposes retry subscriptions on dispose", () => {
    const m = makeMountedView<{ id: string }>({ r1: { id: "r1" } }, false, { q: "init" });
    m.onUpdateParams(() => {
      // Settle synchronously inside updateParams!
      m.stream.setRow("r2", AsyncResult.success({ id: "r2" }, { waiting: false }) as any);
    });

    createRoot((dispose) => {
      const hnd = adaptMountedView(m, { ownsMounted: false });
      flush();
      expect(hnd.refreshing()).toBe(false);

      hnd.retry();
      flush();
      // Synchronous settlement must clear refreshing() immediately instead of sticking at true!
      expect(hnd.refreshing()).toBe(false);
      expect(hnd.count()).toBe(2);

      // Now test async retry + dispose cleans up listeners
      m.onUpdateParams(() => {
        m.loadingCtrl.set(true);
      });
      hnd.retry();
      flush();
      expect(hnd.refreshing()).toBe(true);
      const listenersDuringRetry = m.loadingCtrl.listenerCount;
      expect(listenersDuringRetry).toBeGreaterThanOrEqual(2);

      dispose();
      expect(m.loadingCtrl.listenerCount).toBe(0);
    });
  });

  it("P1-23 & P2-24: syncSolidRouterState reacts to matches-only changes, clears removed params, and decodeContractQuery strips #hash", () => {
    // P2-24: decodeContractQuery strips #hash
    const queryCodecs = {
      tab: { decode: (v: string | null) => v ?? "all" },
      page: { decode: (v: string | null) => Number(v ?? "1") },
    };
    expect(decodeContractQuery(queryCodecs, "/projects/A?tab=bugs&page=2#section-1")).toEqual({ tab: "bugs", page: 2 });
    expect(decodeContractQuery(queryCodecs, "/projects/A#just-hash")).toEqual({ tab: "all", page: 1 });
    expect(decodeContractQuery(queryCodecs, "?tab=open#anchor")).toEqual({ tab: "open", page: 1 });

    // P1-23: matches change triggers sync & navigating /projects/A -> /home clears removed pid param
    const routeSingleton = makeSingleton<Record<string, any>>({ pathname: "/", search: "", hash: "", params: {} });
    const mockBridgeClient: any = {
      mount: () => makeMountedView(),
      park() {},
      singleton: () => routeSingleton,
    };

    const [loc, setLoc] = createSignal({ pathname: "/projects/A", search: "", hash: "" });
    const [params, setParams] = createSignal<Record<string, string | undefined>>({ pid: "A" });
    const [matches, setMatches] = createSignal<readonly any[]>([{ id: "r1" }]);

    const writes: Array<Record<string, any>> = [];
    routeSingleton.subscribe((s) => writes.push({ ...s }));

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      syncSolidRouterState(
        mockBridgeClient,
        {
          location: {
            get pathname() { return loc().pathname; },
            get search() { return loc().search; },
            get hash() { return loc().hash; },
          },
          params: new Proxy(
            {},
            {
              ownKeys: () => Object.keys(params()),
              getOwnPropertyDescriptor: (_t, k) => ({ enumerable: true, configurable: true, value: params()[String(k)] }),
              get: (_t, k) => params()[String(k)],
            },
          ),
          matches,
        },
        {
          routeTable: { name: "route" },
          toRouteState: ({ location: l, params: p, matches: m }) => ({
            pathname: l.pathname,
            ...p,
            matchCount: m?.length ?? 0,
          }),
        },
      );
    });
    flush();
    expect(routeSingleton.get().pid).toBe("A");
    expect(routeSingleton.get().matchCount).toBe(1);

    // Matches-only change triggers sync!
    const countBefore = writes.length;
    setMatches([{ id: "r1" }, { id: "r2" }]);
    flush();
    expect(writes.length).toBeGreaterThan(countBefore);
    expect(routeSingleton.get().matchCount).toBe(2);

    // Navigate /projects/A -> /home removes stale pid param!
    setLoc({ pathname: "/home", search: "", hash: "" });
    setParams({});
    flush();
    expect(routeSingleton.get().pathname).toBe("/home");
    expect(routeSingleton.get().pid).toBeUndefined();

    dispose();
  });

  it("P2-26: standalone form IDs are deterministic across separate owners (SSR/client parity) and resettable", () => {
    const formDef: any = {
      __uivmModelForm: true,
      name: "login",
      action: "/login",
      method: "post",
      fieldNames: ["email"],
      fields: { email: { name: "email", label: "Email", control: "text", required: false, options: [] } },
      context: [],
      initialValues: { email: "" },
    };

    let ssrIds: string[] = [];
    createRoot((d) => {
      const f1 = createSolidForm(formDef);
      const f2 = createSolidForm(formDef);
      ssrIds = [f1.fields.email!.id, f2.fields.email!.id];
      d();
    });

    let clientIds: string[] = [];
    createRoot((d) => {
      const f1 = createSolidForm(formDef);
      const f2 = createSolidForm(formDef);
      clientIds = [f1.fields.email!.id, f2.fields.email!.id];
      d();
    });

    // Identical across separate roots!
    expect(clientIds).toEqual(ssrIds);
    expect(ssrIds[0]).not.toBe(ssrIds[1]);

    // Unowned fallback resets cleanly via resetSolidFormIdScope()
    resetSolidFormIdScope();
    const u1 = createSolidForm(formDef).fields.email!.id;
    resetSolidFormIdScope();
    const u2 = createSolidForm(formDef).fields.email!.id;
    expect(u1).toBe(u2);
  });
});

// ---------------------------------------------------------------------------
// 2. Template Engine v2 & Hydration fixes
// ---------------------------------------------------------------------------

describe("Template Engine v2 & Hydration fixes (P0-03, P1-05..P1-16)", () => {
  it("P1-05: createHtmlTemplate clones skeletons via doc.importNode(skeleton, true)", () => {
    const spy = vi.spyOn(document, "importNode");
    const tpl = createHtmlTemplate(`<div class="p105"><span>ok</span></div>`);
    const n1 = tpl(document);
    const n2 = tpl(document);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(n1.ownerDocument).toBe(document);
    expect(n2.ownerDocument).toBe(document);
    expect(n1).not.toBe(n2);
    spy.mockRestore();
  });

  it("delegates composed clicks only once across an open shadow boundary", () => {
    const outer = document.createElement("div");
    const inner = document.createElement("button");
    outer.attachShadow({ mode: "open" }).append(inner);
    const click = vi.fn();
    const stop = withDetachedDelegationRoot(inner, () => delegateEvent(inner, "click", click));
    document.body.append(outer);
    try {
      inner.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
      expect(click).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      outer.remove();
    }
  });

  it("hydrates empty static text next to reactive text", () => {
    const T = createTemplate<{ label: string }>((t, slot) =>
      t.p(t.text(""), slot.text(p => p.label)),
    );
    const host = document.createElement("div");
    host.innerHTML = "<p>Hello</p>";
    const node = host.firstChild;
    const handle = hydrate(host, () => T({ label: "Hello" }));
    expect(host.firstChild).toBe(node);
    expect(host.textContent).toBe("Hello");
    handle.unmount();
  });

  it("P1-06: coalesces adjacent static text literals so walker & hydration never mismatch", () => {
    const T = createTemplate<{ name: () => string }>((t, slot) =>
      t.p("Hello", ", ", "world", " - ", slot.text((p) => p.name())),
    );
    const [name, setName] = createSignal("Alice");
    const host = document.createElement("div");
    const handle = mount(host, () => T({ name }));
    expect(host.textContent).toBe("Hello, world - Alice");

    setName("Bob");
    flush();
    expect(host.textContent).toBe("Hello, world - Bob");
    handle.unmount();
  });

  it("P1-07: reusing a blueprint node (t.div(x, x)) allocates distinct capture indices for mount and hydration", () => {
    const T = createTemplate<{ label: () => string }>((t, slot) => {
      const badge = t.span({ class: "dup" }, slot.text((p) => p.label()));
      return t.div(badge, badge);
    });

    const [label, setLabel] = createSignal("v1");
    const host = document.createElement("div");
    const h1 = mount(host, () => T({ label }));
    const spans = host.querySelectorAll("span.dup");
    expect(spans.length).toBe(2);
    expect(spans[0]!.textContent).toBe("v1");
    expect(spans[1]!.textContent).toBe("v1");

    setLabel("v2");
    flush();
    expect(spans[0]!.textContent).toBe("v2");
    expect(spans[1]!.textContent).toBe("v2");
    h1.unmount();

    // Also hydrates cleanly with both spans adopted in-place!
    const hydHost = document.createElement("div");
    hydHost.innerHTML = `<div><span class="dup">v2</span><span class="dup">v2</span></div>`;
    const ssrSpan0 = hydHost.querySelectorAll("span.dup")[0];
    const ssrSpan1 = hydHost.querySelectorAll("span.dup")[1];
    const h2 = hydrate(hydHost, () => T({ label }));
    expect(hydHost.querySelectorAll("span.dup")[0]).toBe(ssrSpan0);
    expect(hydHost.querySelectorAll("span.dup")[1]).toBe(ssrSpan1);

    setLabel("v3");
    flush();
    expect(ssrSpan0!.textContent).toBe("v3");
    expect(ssrSpan1!.textContent).toBe("v3");
    h2.unmount();
  });

  it("P1-08: hydration validates static text mismatches and unexpected trailing siblings, falling back cleanly", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const T = createTemplate<{ n: () => number }>((t, slot) =>
      t.div(t.p("Static prefix: ", slot.text((p) => p.n()))),
    );
    const [n, setN] = createSignal(5);

    // Mismatched static text
    const host1 = document.createElement("div");
    host1.innerHTML = `<div><p>WRONG PREFIX: 5</p></div>`;
    const ssrRoot1 = host1.firstElementChild;
    const h1 = hydrate(host1, () => T({ n }));
    expect(warn).toHaveBeenCalled();
    expect(host1.firstElementChild).not.toBe(ssrRoot1);
    expect(host1.textContent).toBe("Static prefix: 5");
    setN(6);
    flush();
    expect(host1.textContent).toBe("Static prefix: 6");
    h1.unmount();

    // Unexpected trailing sibling
    warn.mockClear();
    const host2 = document.createElement("div");
    host2.innerHTML = `<div><p>Static prefix: 6</p><span>INTRUDER</span></div>`;
    const ssrRoot2 = host2.firstElementChild;
    const h2 = hydrate(host2, () => T({ n }));
    expect(warn).toHaveBeenCalled();
    expect(host2.firstElementChild).not.toBe(ssrRoot2);
    expect(host2.querySelector("span")).toBeNull();
    h2.unmount();
    warn.mockRestore();
  });

  it("P1-09: unowned mount(host, T(props)) creates a managed root and disposes signals/events on unmount", () => {
    let computeCount = 0;
    let refCleaned = false;
    const T = createTemplate<{ count: () => number }>((t, slot) =>
      t.div(
        slot.ref(() => () => { refCleaned = true; }),
        slot.text((p) => {
          computeCount++;
          return `Count: ${p.count()}`;
        }),
      ),
    );

    const [count, setCount] = createSignal(1);
    const host = document.createElement("div");
    // Unowned direct node (NOT wrapped in a thunk!)
    const node = T({ count });
    const handle = mount(host, node);
    expect(host.textContent).toBe("Count: 1");
    const beforeUnmount = computeCount;

    handle.unmount();
    expect(refCleaned).toBe(true);

    // Signal updates after unmount MUST NOT re-run template effects!
    setCount(2);
    setCount(3);
    flush();
    expect(computeCount).toBe(beforeUnmount);
    expect(node.textContent).toBe("Count: 1");
  });

  it("P1-10, P1-11 & P1-15: _$spread cleans up removed props/styles/attrs/refs/events, tracks getters, diffs handlers, and supports *Capture", () => {
    const el = document.createElement("input");
    const parent = document.createElement("div");
    parent.appendChild(el);
    document.body.appendChild(parent);

    const [step, setStep] = createSignal(0);
    const [dynVal, setDynVal] = createSignal("hello");
    const refEvents: string[] = [];
    const order: string[] = [];
    const stableClick = () => order.push("bubble");
    const captureClick = () => order.push("capture");
    const gotPtr = vi.fn();
    const stableRef = () => {
      refEvents.push("mount:r1");
      return () => refEvents.push("clean:r1");
    };

    const addSpy = vi.spyOn(el, "addEventListener");
    const rmSpy = vi.spyOn(el, "removeEventListener");

    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      _$spread(el, () => {
        const s = step();
        if (s === 0) {
          return {
            disabled: true,
            checked: true,
            get value() {
              return dynVal();
            },
            "data-x": "1",
            style: { color: "red", backgroundColor: "blue" },
            onClick: stableClick,
            onClickCapture: captureClick,
            onGotPointerCapture: gotPtr,
            ref: stableRef,
          };
        }
        if (s === 1) {
          // Keep same onClick & onClickCapture identity; switch style to string; drop data-x, disabled, checked
          return {
            style: "margin-top: 4px",
            onClick: stableClick,
            onClickCapture: captureClick,
          };
        }
        // Nullish spread treated as empty -> cleans up everything
        return null;
      });
    });
    flush();

    expect(el.disabled).toBe(true);
    expect(el.checked).toBe(true);
    expect(el.value).toBe("hello");
    expect(el.getAttribute("data-x")).toBe("1");
    expect(el.style.color).toBe("red");
    expect(refEvents).toEqual(["mount:r1"]);

    // Note: disabled <input> suppresses mouse clicks in DOM; test capture+bubble order on a non-disabled element too
    const btn = document.createElement("button");
    parent.appendChild(btn);
    let disposeBtn!: () => void;
    createRoot((d) => {
      disposeBtn = d;
      _$spread(btn, () => {
        const s = step();
        if (s === 0) return { onClick: stableClick, onClickCapture: captureClick, onGotPointerCapture: gotPtr };
        if (s === 1) return { onClick: stableClick, onClickCapture: captureClick };
        return null;
      });
    });
    flush();

    // Capture handler runs before bubble handler
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(order).toEqual(["capture", "bubble"]);

    // Native gotpointercapture is NOT stripped of "Capture"
    btn.dispatchEvent(new Event("gotpointercapture"));
    expect(gotPtr).toHaveBeenCalledTimes(1);

    // Reactive getter inside spread tracks dynVal()
    setDynVal("world");
    flush();
    expect(el.value).toBe("world");

    const addCallsBeforeStep1 = addSpy.mock.calls.length;
    const rmCallsBeforeStep1 = rmSpy.mock.calls.length;

    // Step 1: removed props/attrs/ref cleaned up; unchanged capture handler NOT removed/re-added
    setStep(1);
    flush();
    expect(el.disabled).toBe(false);
    expect(el.checked).toBe(false);
    expect(el.value).toBe("");
    expect(el.hasAttribute("data-x")).toBe(false);
    expect(el.style.color).toBe("");
    expect(el.style.marginTop).toBe("4px");
    expect(refEvents).toEqual(["mount:r1", "clean:r1"]);
    // Only gotpointercapture removed; captureClick was NOT re-added
    expect(addSpy.mock.calls.length).toBe(addCallsBeforeStep1);
    expect(rmSpy.mock.calls.length).toBe(rmCallsBeforeStep1 + 1);

    // Step 2: nullish spread clears style string & remaining events
    setStep(2);
    flush();
    expect(el.style.cssText).toBe("");
    order.length = 0;
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(order).toEqual([]);

    disposeBtn();
    dispose();
    parent.remove();
    addSpy.mockRestore();
    rmSpy.mockRestore();
  });

  it("P1-12: delegated events work on re-dispatched Event instances and re-parented detached hosts", () => {
    const host = document.createElement("div");
    let clicks = 0;
    const handle = mount(host, () =>
      h.template<{}>((t, slot) => t.button(slot.on("click", () => { clicks++; }), "Go"))({}),
    );
    const btn = host.querySelector("button")!;

    // 1. Detached host click works, and re-dispatching the SAME Event object fires again!
    const ev = new MouseEvent("click", { bubbles: true });
    btn.dispatchEvent(ev);
    btn.dispatchEvent(ev);
    expect(clicks).toBe(2);

    // 2. Re-parenting host into document still fires EXACTLY ONCE per click (no double fire!)
    document.body.appendChild(host);
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clicks).toBe(3);

    handle.unmount();
    host.remove();
  });

  it("P1-13: SVG filter primitives receive SVG_NS and hydration verifies namespaceURI", () => {
    const SvgT = createTemplate<{}>((t) =>
      t.svg(
        t.defs(t.filter({ id: "f1" }, (t as any).feGaussianBlur({ stdDeviation: "2" }), (t as any).feOffset({ dx: "1" }))),
        t.rect({ width: "10", height: "10" }),
      ),
    );

    const host = document.createElement("div");
    const h1 = mount(host, () => SvgT({}));
    const blur = host.querySelector("feGaussianBlur") ?? host.querySelector("fegaussianblur");
    const offset = host.querySelector("feOffset") ?? host.querySelector("feoffset");
    expect(blur?.namespaceURI).toBe(SVG_NS);
    expect(offset?.namespaceURI).toBe(SVG_NS);
    h1.unmount();

    // Wrong-namespace element must NOT be adopted during hydration
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const PathT = createTemplate<{}>((t) => t.path({ d: "M0 0" }));
    const hydHost = document.createElement("div");
    const wrongHtmlPath = document.createElement("path"); // HTML namespace, NOT SVG_NS!
    hydHost.appendChild(wrongHtmlPath);
    const h2 = hydrate(hydHost, () => PathT({}));
    expect(hydHost.firstElementChild).not.toBe(wrongHtmlPath);
    expect(hydHost.firstElementChild?.namespaceURI).toBe(SVG_NS);
    expect(warn).toHaveBeenCalled();
    h2.unmount();
    warn.mockRestore();
  });

  it("P1-14: static and dynamic <select value> apply after options mount and mark matching <option selected> in SSR", () => {
    const StaticSelect = createTemplate<{}>((t) =>
      t.select(
        { value: "b" },
        t.option({ value: "a" }, "Alpha"),
        t.optgroup({ label: "Group" }, t.option({ value: "b" }, "Beta")),
      ),
    );

    // Client DOM mount
    const host = document.createElement("div");
    const h1 = mount(host, () => StaticSelect({}));
    expect((host.querySelector("select") as HTMLSelectElement).value).toBe("b");
    h1.unmount();

    // SSR string output marks matching <option selected>
    const g = globalThis as Record<PropertyKey, unknown>;
    g[SSR_FLAG] = true;
    g[SSR_STRING_MODE] = true;
    try {
      const staticHtml = (StaticSelect({}) as any).toHtml();
      expect(staticHtml).toContain(`<option value="b" selected>Beta</option>`);
      expect(staticHtml).not.toContain(`<option value="a" selected>`);

      const DynSelect = createTemplate<{ sel: () => string }>((t, slot) =>
        t.select(
          slot.prop("value", (p) => p.sel()),
          t.option({ value: "x" }, "X"),
          t.option({ value: "y" }, "Y"),
        ),
      );
      const dynHtml = (DynSelect({ sel: () => "y" }) as any).toHtml();
      expect(dynHtml).toContain(`<option value="y" selected>Y</option>`);
      expect(dynHtml).not.toContain(`<option value="x" selected>`);
    } finally {
      delete g[SSR_FLAG];
      delete g[SSR_STRING_MODE];
    }
  });

  it("P1-16: _$prepareHydrate tracks nested marker depth and preserves nested SSR DOM for in-place adoption", () => {
    const ChildT = createTemplate<{ msg: () => string }>((t, slot) =>
      t.span({ class: "child" }, slot.text((p) => p.msg())),
    );
    const host = document.createElement("div");
    // Nested <!--$-->...<!--/--> inside outer <!--$-->...<!--/-->!
    host.innerHTML = `<section><!--$--><div class="wrap"><!--$--><span class="child">hi</span><!--/--></div><!--/--></section>`;
    const section = host.firstElementChild!;
    const ssrWrap = section.querySelector(".wrap")!;
    const ssrSpan = section.querySelector(".child")!;

    _$prepareHydrate(section);
    // Outer closing marker remains in section so walker indices stay stable
    const outerEnd = section.firstChild!;
    expect(outerEnd.nodeType).toBe(8);
    expect((outerEnd as Comment).data).toBe("/");

    const [msg, setMsg] = createSignal("hi");
    let dispose!: () => void;
    createRoot((d) => {
      dispose = d;
      _$insert(
        section,
        () => {
          const innerT = createTemplate<{}>((t, slot) =>
            t.div({ class: "wrap" }, slot.child(() => ChildT({ msg }))),
          );
          return innerT({});
        },
        outerEnd,
      );
    });
    flush();

    expect(section.querySelector(".wrap")).toBe(ssrWrap);
    expect(section.querySelector(".child")).toBe(ssrSpan);
    setMsg("updated");
    flush();
    expect(ssrSpan.textContent).toBe("updated");
    dispose();
  });

  it("P0-03: _$ssrChild / serializeSsrChild escapes plain strings while preserving trusted SsrHtmlNode chunks", () => {
    const trusted = _$ssr(["<b>", "</b>"], _$ssrChild("<script>alert(1)</script>"));
    expect(trusted.html).toBe("<b>&lt;script&gt;alert(1)&lt;/script&gt;</b>");
    expect(serializeSsrChild(trusted)).toBe("<b>&lt;script&gt;alert(1)&lt;/script&gt;</b>");
    expect(_$ssrChild(`<img onerror="x">`)).toBe("&lt;img onerror=\"x\"&gt;");
  });
});

// ---------------------------------------------------------------------------
// 3. DOM Core, UX, Dialog & DOM Router fixes
// ---------------------------------------------------------------------------

describe("DOM Core, UX, Dialog & DOM Router fixes", () => {
  it("index.ts: keyed-list insert+delete of a previously absent key in one batch produces zero phantom slots", () => {
    const stream = makeMockStream<{ id: string }>({ a: { id: "a" } });
    const host = document.createElement("div");
    const handle = mount(host, () =>
      h.for(stream, {
        tag: "ul",
        itemTag: "li",
        render: (item) => h.text(() => item().id),
      }),
    );

    expect(host.querySelectorAll("li").length).toBe(1);

    // Emit insert + delete for previously absent key "ghost" in a single batch (final stream.get("ghost") === undefined)
    stream.emit([
      { path: ["ghost"], value: AsyncResult.success({ id: "ghost" }, { waiting: false }) as any, weight: 1, clock: ZERO_CLK },
      { path: ["ghost"], value: AsyncResult.initial(false) as any, weight: -1, clock: ZERO_CLK },
    ]);
    flush();

    expect(host.querySelectorAll("li").length).toBe(1);
    expect(handle.stats().slots).toBe(1);
    handle.unmount();
  });

  it("index.ts: mount() with a DocumentFragment root removes all fragment child nodes and disposes mounted lists on unmount", () => {
    const stream = makeMockStream<{ id: string }>({ a: { id: "a" } });
    const host = document.createElement("div");
    const handle = mount(host, () => {
      const frag = document.createDocumentFragment();
      frag.appendChild(h.p("first"));
      frag.appendChild(
        h.for(stream, {
          tag: "ul",
          itemTag: "li",
          render: (item) => h.text(() => item().id),
        }),
      );
      frag.appendChild(h.p("last"));
      return frag;
    });

    expect(host.children.length).toBe(3);
    expect(handle.stats().lists).toBe(1);

    handle.unmount();
    expect(host.children.length).toBe(0);
    expect(handle.stats().lists).toBe(0);
  });

  it("ux.ts: debounced tx.field captures original row key on input and flushes to row A when switching row() A -> B", () => {
    vi.useFakeTimers();
    try {
      const patches: Array<{ key: string; partial: any }> = [];
      const table = { __ivmTable: { name: "issues", keyColumn: "id" } };
      const writeHandle: any = {
        table,
        insert: () => ({ settled: Promise.resolve() }),
        patch: (key: string, partial: any) => {
          patches.push({ key, partial });
          return { settled: Promise.resolve() };
        },
      };

      const [activeRow, setActiveRow] = createSignal({ id: "A", title: "Alpha" });
      const tx = createTxState();
      const host = document.createElement("div");
      const handle = mount(host, () =>
        h.input({ attrs: tx.field(writeHandle, activeRow, "title", { debounceMs: 200 }) }),
      );
      const input = host.querySelector("input")!;

      // User starts typing into row A
      input.value = "Alpha-edited";
      input.dispatchEvent(new Event("input", { bubbles: true }));

      // Before debounce expires, selection switches from row A -> row B!
      setActiveRow({ id: "B", title: "Beta" });
      flush();

      // Advance timer well past debounce
      vi.advanceTimersByTime(300);

      // Must patch ONLY row A with "Alpha-edited" — NEVER row B!
      expect(patches).toEqual([{ key: "A", partial: { title: "Alpha-edited" } }]);
      expect(input.value).toBe("Beta");
      handle.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ux.ts: synchronous Standard Schema validation explicitly rejects async thenables instead of treating them as valid", () => {
    const asyncTable = {
      __ivmTable: {
        name: "asyncTable",
        schema: {
          "~standard": {
            validate: () => Promise.resolve({ value: { id: "1" } }),
          },
        },
      },
    };
    const inserted: any[] = [];
    const writeHandle: any = {
      table: asyncTable,
      insert: (row: any) => {
        inserted.push(row);
        return { settled: Promise.resolve() };
      },
      patch: () => ({ settled: Promise.resolve() }),
    };

    const tx = createTxState();
    expect(tx.insert(writeHandle, { id: "1" })).toBeUndefined();
    expect(inserted.length).toBe(0);
    expect(tx.status()).toBe("error");
    expect(tx.errorMessage()).toMatch(/async/i);

    const draft = createDraft(makeSingleton({ id: "1" }));
    expect(draft.insert(writeHandle, { id: "1" })).toBeUndefined();
    expect(inserted.length).toBe(0);
    expect(draft.errorMessage()).toMatch(/async/i);
  });

  it("dialog.ts: closing a non-topmost stacked modal dialog does not steal focus from the topmost dialog", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    document.body.appendChild(trigger);
    trigger.focus();

    const [openA, setOpenA] = createSignal(true);
    const [openB, setOpenB] = createSignal(false);
    let btnB!: HTMLButtonElement;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const handle = mount(host, () => [
      createDialog({
        open: openA,
        onClose: () => setOpenA(false),
        content: () => h.button("Inside A"),
      }),
      createDialog({
        open: openB,
        onClose: () => setOpenB(false),
        content: () =>
          h.button({ ref: (el: HTMLButtonElement) => { btnB = el; } }, "Inside B"),
      }),
    ]);

    await Promise.resolve();
    // Open dialog B on top of dialog A
    setOpenB(true);
    flush();
    await Promise.resolve();
    expect(document.activeElement).toBe(btnB);

    // Close non-topmost dialog A while B is still open — MUST NOT steal focus from btnB!
    setOpenA(false);
    flush();
    expect(document.activeElement).toBe(btnB);

    // Closing topmost dialog B DOES restore focus cleanly
    setOpenB(false);
    flush();
    expect(document.activeElement).not.toBe(btnB);

    handle.unmount();
    host.remove();
    trigger.remove();
  });

  it("router.ts: keys required dependency watchers per layer+alias AND preserves progressive transition lease on query changes after fallback swap (P2-3)", () => {
    const parentView = makeMountedView<{ id: string }>({}, true);
    const childView = makeMountedView<{ id: string }>({}, true);

    const parentSurface = {
      resolve: () => ({
        req: { views: { items: parentView } },
        dispose() {},
      }),
      render: (_req: any, props: any) => h.div({ class: "parent" }, props.child),
    };
    const childSurface = {
      resolve: () => ({
        req: { views: { items: childView } },
        dispose() {},
      }),
      render: () => h.div({ class: "child" }, "Child Content"),
    };

    let nowMs = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const clock = {
      now: () => nowMs,
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        timers.set(id, { at: nowMs + ms, fn });
        return id;
      },
      clearTimeout: (id: unknown) => {
        timers.delete(id as number);
      },
    };
    const advanceClock = (ms: number) => {
      nowMs += ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= nowMs);
        if (!due.length) break;
        for (const [id, t] of due) {
          if (timers.delete(id)) t.fn();
        }
      }
    };

    const homeSurface = {
      resolve: () => ({ req: {}, dispose() {} }),
      render: () => h.div({ class: "home" }, "Home"),
    };
    const makeHomeMatch = (): RouterMatchLike => ({
      id: "home",
      url: "/home",
      params: {},
      query: {},
      chain: [
        {
          id: "home",
          instanceKey: "home:1",
          route: { id: "home", path: "/home", surface: homeSurface },
          params: {},
          query: {},
        },
      ],
    });
    const makeItemsMatch = (url: string, query: Record<string, string>, loaderKey: string): RouterMatchLike => ({
      id: "child",
      url,
      params: {},
      query,
      chain: [
        {
          id: "parent",
          instanceKey: "parent:1",
          route: { id: "parent", path: "/items", surface: parentSurface, transition: { holdMs: 100, waitFor: ["items"] } },
          params: {},
          query,
        },
        {
          id: "child",
          instanceKey: "child:1",
          loaderKey,
          route: { id: "child", path: "/items", surface: childSurface, transition: { holdMs: 100, waitFor: ["items"] } },
          params: {},
          query,
        },
      ],
    });

    let currentMatch: RouterMatchLike = makeHomeMatch();
    const routerSubs = new Set<(m: RouterMatchLike) => void>();
    const emitMatch = (next: RouterMatchLike) => {
      currentMatch = next;
      for (const fn of [...routerSubs]) fn(next);
      flush();
    };
    const router: RouterLike = {
      cache: { parkMs: 0, maxParked: 0 },
      subscribe(fn: (m: RouterMatchLike) => void) {
        routerSubs.add(fn);
        return () => routerSubs.delete(fn);
      },
      current: Object.assign(() => currentMatch, {
        get: () => currentMatch,
        subscribe(fn: (m: RouterMatchLike) => void) {
          routerSubs.add(fn);
          return () => routerSubs.delete(fn);
        },
      }),
      navigate: () => {},
      href: (id) => `/${id}`,
    };

    const container = document.createElement("div");
    let outlet!: ReturnType<typeof mountRouterOutlet>;
    let disposeOutlet!: () => void;
    createRoot((d) => {
      disposeOutlet = d;
      outlet = mountRouterOutlet(container, router, {
        transition: { clock, holdMs: 100, indicatorDelayMs: 50, minimumIndicatorMs: 0 },
      });
    });
    flush();
    expect(container.querySelector(".home")).not.toBeNull();

    // Navigate /home -> /items?tab=a (both parent & child have required view named "items")
    emitMatch(makeItemsMatch("/items?tab=a", { tab: "a" }, "tab=a"));
    expect(outlet.transition().phase).toBe("holding");

    // Settling ONLY parentView MUST NOT commit while childView (also named "items") is still loading!
    parentView.loadingCtrl.set(false);
    flush();
    expect(outlet.transition().phase).toBe("holding");

    // Advance past holdMs -> swaps into DOM in "fallback" phase (swappedIntoDom === true)
    advanceClock(120);
    flush();
    expect(outlet.transition().phase).toBe("fallback");
    expect(container.querySelector(".child")).not.toBeNull();

    // Perform a query/filter change on the SAME mounted chain (/items?tab=a -> /items?tab=b)
    // Reviewer 1 P2-3: MUST NOT cancel the active unsettled fallback attempt!
    emitMatch(makeItemsMatch("/items?tab=b", { tab: "b" }, "tab=b"));
    expect(outlet.transition().phase).toBe("fallback");

    // Now settle childView — transition commits cleanly!
    childView.loadingCtrl.set(false);
    flush();
    expect(outlet.transition().phase).toBe("committed");

    outlet.dispose();
    disposeOutlet();
  });
});
