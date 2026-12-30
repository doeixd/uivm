import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createEffect,
  createRoot,
  createSignal,
  flush,
  getOwner,
  onCleanup,
  runWithOwner,
} from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  AsyncResult,
  Cause,
  IvmAuthError,
  IvmValidationError,
  type Delta,
  type Entry,
} from "@doeixd/uivm-core";
import {
  bindCommand,
  createDb,
  createForm,
  createMemoryHarness,
  defineAction,
  defineCommands,
  defineDerivedValue,
  defineDerivedView,
  defineSurface,
  defineView,
  eq,
  fromDrizzle,
  hydrateClient,
  implementAction,
  localSingleton,
  route,
  service,
  table,
  urlParam,
} from "@doeixd/uivm-planner";
import { withUivmRoute } from "@doeixd/uivm-planner/solid-router";
import { createSolidRouterBridge } from "@doeixd/uivm/solid-router";
import {
  UivmProvider,
  adaptMountedView,
  createSolidForm,
  createSolidHooks,
  useClient,
  useSurface,
  useView,
  type SolidMountedViewLike,
  type SolidUivmClientLike,
} from "../src/solid.js";
import {
  createContractRouteConfig,
  decodeContractQuery,
  syncSolidRouterState,
  useIvmView,
} from "../src/solid-router.js";

interface Issue {
  id: string;
  projectId: string;
  key: string;
  title: string;
  status: "backlog" | "in_progress" | "done";
  priority: "low" | "medium" | "high";
  done: boolean;
}

function makeControlledMockView<Row>(initialEntries: Array<[string, Entry<Row, unknown>]>, initialLoading = false) {
  let orderVer = 0;
  let orderedKeys = initialEntries.map(([k]) => k);
  const map = new Map<string, Entry<Row, unknown>>(initialEntries);
  let loading = initialLoading;

  const rowListeners = new Set<(deltas?: readonly Delta<Row, unknown>[]) => void>();
  const oneListeners = new Set<(entry?: Entry<Row, unknown>) => void>();
  const countListeners = new Set<(count?: number) => void>();
  const loadingListeners = new Set<(l: boolean) => void>();
  let disposeCount = 0;

  const emitAll = (deltas: readonly Delta<Row, unknown>[]) => {
    for (const l of [...rowListeners]) l(deltas);
    const first = orderedKeys[0] !== undefined ? map.get(orderedKeys[0]) : undefined;
    for (const l of [...oneListeners]) l(first);
    for (const l of [...countListeners]) l(orderedKeys.length);
  };

  const mounted: SolidMountedViewLike<Row> = {
    view: { name: "mockView" },
    rows: {
      keys: () => [...orderedKeys],
      get: (k) => map.get(k),
      subscribe: (l) => {
        rowListeners.add(l);
        return () => rowListeners.delete(l);
      },
      orderVersion: () => orderVer,
    },
    one: {
      get: () => (orderedKeys[0] !== undefined ? map.get(orderedKeys[0]) : undefined),
      subscribe: (l) => {
        oneListeners.add(l);
        return () => oneListeners.delete(l);
      },
    },
    count: {
      get: () => orderedKeys.length,
      subscribe: (l) => {
        countListeners.add(l);
        return () => countListeners.delete(l);
      },
    },
    loading: {
      get: () => loading,
      subscribe: (l) => {
        loadingListeners.add(l);
        return () => loadingListeners.delete(l);
      },
    },
    dispose() {
      disposeCount++;
    },
  };

  return {
    mounted,
    get disposeCount() {
      return disposeCount;
    },
    setLoading(next: boolean) {
      loading = next;
      for (const l of [...loadingListeners]) l(next);
    },
    setEntry(key: string, entry: Entry<Row, unknown>) {
      const existed = map.has(key);
      map.set(key, entry);
      if (!existed) {
        orderedKeys.push(key);
        orderVer++;
      }
      emitAll([{ path: [key], value: entry, weight: 1, clock: { serverLsn: 1n, clientSeq: 0 } }]);
    },
    removeKey(key: string) {
      const prev = map.get(key);
      if (!prev) return;
      map.delete(key);
      orderedKeys = orderedKeys.filter((k) => k !== key);
      orderVer++;
      emitAll([{ path: [key], value: prev, weight: -1, clock: { serverLsn: 2n, clientSeq: 0 } }]);
    },
  };
}

function mountInProvider<TClient extends SolidUivmClientLike>(
  client: TClient,
  fn: () => void,
  opts?: { readonly owned?: boolean },
): () => void {
  const dispose = createRoot((d) => {
    const tree = UivmProvider({
      client,
      ...(opts?.owned !== undefined ? { owned: opts.owned } : {}),
      children: () => {
        fn();
        return null;
      },
    });
    // Observe the provider memo (exactly what Solid JSX `insert` / `render` does!)
    createEffect(() => tree(), () => {});
    return d;
  });
  flush();
  return dispose;
}

// ---------------------------------------------------------------------------
// 1. UivmProvider & useClient
// ---------------------------------------------------------------------------

describe("@doeixd/uivm/solid — UivmProvider & useClient", () => {
  it("throws an actionable error when useClient() is called without a provider or explicit client", () => {
    createRoot((dispose) => {
      expect(() => useClient()).toThrowError(
        /useClient\(\) must be called inside <UivmProvider client=\{\.\.\.\}> or passed an explicit \{ client \} option\./,
      );
      dispose();
    });
  });

  it("borrows client by default (survives unmount) and disposes only when owned: true", () => {
    let borrowedDisposeCount = 0;
    const borrowedClient: SolidUivmClientLike = {
      mount: () => makeControlledMockView([]).mounted,
      dispose() {
        borrowedDisposeCount++;
      },
    };

    let resolvedInside: SolidUivmClientLike | undefined;
    const disposeBorrowed = mountInProvider(borrowedClient, () => {
      resolvedInside = useClient();
    });

    expect(resolvedInside).toBe(borrowedClient);
    disposeBorrowed();
    // Borrowed client MUST survive provider unmount!
    expect(borrowedDisposeCount).toBe(0);

    let ownedDisposeCount = 0;
    const ownedClient: SolidUivmClientLike = {
      mount: () => makeControlledMockView([]).mounted,
      dispose() {
        ownedDisposeCount++;
      },
    };

    const disposeOwned = mountInProvider(
      ownedClient,
      () => {
        expect(useClient()).toBe(ownedClient);
      },
      { owned: true },
    );

    expect(ownedDisposeCount).toBe(0);
    disposeOwned();
    // Owned client MUST be disposed when provider unmounts!
    expect(ownedDisposeCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. useView — reactive params, incremental 100-row list, status states, shared cut ref-counting
// ---------------------------------------------------------------------------

describe("@doeixd/uivm/solid — useView", () => {
  it("rebinds reactive params: () => ({ projectId: pid() }) across projects without stale bleed and ignores stale generations", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const routeTable = localSingleton("route", { projectId: "p1" });

    const projectIssuesView = defineView({
      name: "solidProjectIssues",
      tables: { issues, route: routeTable },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const harness = createMemoryHarness({
      views: [projectIssuesView],
      tables: [issues],
      localTables: [routeTable],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "CORE-1", title: "Core One", status: "backlog", priority: "high", done: false },
          { id: "i2", projectId: "p1", key: "CORE-2", title: "Core Two", status: "backlog", priority: "medium", done: false },
          { id: "i3", projectId: "p2", key: "SYNC-1", title: "Sync Alpha", status: "backlog", priority: "low", done: false },
        ],
      },
    });

    const [pid, setPid] = createSignal("p1");
    let handle!: ReturnType<typeof useView<typeof projectIssuesView>>;

    const dispose = mountInProvider(harness.client, () => {
      handle = useView(projectIssuesView, {
        params: () => ({ projectId: pid() }),
        parkMs: 0,
      });
    });

    await harness.flush();
    await Promise.resolve();

    expect(handle.ready()).toBe(true);
    expect(handle.rows().map((r) => r.id)).toEqual(["i1", "i2"]);
    expect(handle.successKeys()).toEqual(["i1", "i2"]);

    // Switch to p2 -> NO stale bleed of p1 rows under p2!
    setPid("p2");
    flush();

    // Immediately after switching to p2 (before p2 server frame arrives), p1 rows MUST NOT bleed!
    expect(handle.rows().every((r) => r.projectId === "p2")).toBe(true);
    expect(handle.rows().map((r) => r.id)).not.toContain("i1");

    await harness.flush();
    await Promise.resolve();

    expect(handle.ready()).toBe(true);
    expect(handle.refreshing()).toBe(false);
    expect(handle.rows().map((r) => r.id)).toEqual(["i3"]);
    expect(handle.value()?.title).toBe("Sync Alpha");

    // Rapid generation churn: p1 -> p2 -> p1 before frames settle
    setPid("p1");
    flush();
    setPid("p2");
    flush();
    setPid("p1");
    flush();

    await harness.flush();
    await Promise.resolve();

    expect(handle.rows().map((r) => r.id)).toEqual(["i1", "i2"]);
    expect(handle.rows().every((r) => r.projectId === "p1")).toBe(true);

    dispose();
    await harness.dispose();
    expect(harness.server.stats().activeCuts).toBe(0);
  });

  it("100-row incremental keyed read: 1-row edit triggers 0 successKeys(), 0 sibling cell, 1 target cell notifications, and reclaims removed cells", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const allIssuesView = defineView({
      name: "solidBench100",
      tables: { issues },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const initialIssues: Issue[] = Array.from({ length: 100 }, (_, idx) => {
      const id = `i${String(idx + 1).padStart(3, "0")}`;
      return {
        id,
        projectId: "p1",
        key: `PLS-${idx + 1}`,
        title: `Issue #${idx + 1}`,
        status: "backlog",
        priority: "medium",
        done: false,
      };
    });

    const harness = createMemoryHarness({
      views: [allIssuesView],
      tables: [issues],
      initialData: { issues: initialIssues },
    });

    let handle!: ReturnType<typeof useView<typeof allIssuesView>>;
    let successKeysRuns = 0;
    let sibling001Runs = 0;
    let sibling099Runs = 0;
    let target042Runs = 0;
    let lastTargetTitle = "";
    let lastTargetRef: readonly string[] | undefined;

    const dispose = createRoot((d) => {
      handle = useView(allIssuesView, { client: harness.client, parkMs: 0 });
      return d;
    });

    await harness.flush();
    await Promise.resolve();

    expect(handle.successKeys().length).toBe(100);
    // Lazy allocation: zero cells allocated before calling `row(id)`!
    expect(handle.stats().retainedCells).toBe(0);

    const disposeEffects = createRoot((d) => {
      const row001 = handle.row("i001");
      const row042 = handle.row("i042");
      const row099 = handle.row("i099");

      createEffect(
        () => handle.successKeys(),
        (keys) => {
          successKeysRuns++;
          lastTargetRef = keys;
        },
      );
      createEffect(
        () => row001.value()?.title,
        () => {
          sibling001Runs++;
        },
      );
      createEffect(
        () => row099.value()?.title,
        () => {
          sibling099Runs++;
        },
      );
      createEffect(
        () => row042.value()?.title,
        (t) => {
          target042Runs++;
          lastTargetTitle = t ?? "";
        },
      );
      return d;
    });
    flush();

    // Only the 3 accessed keys allocated cells (NOT 100!)
    expect(handle.stats().retainedCells).toBe(3);

    // Reset counters after initial effect runs
    const keysRefBeforeEdit = lastTargetRef;
    successKeysRuns = 0;
    sibling001Runs = 0;
    sibling099Runs = 0;
    target042Runs = 0;

    // Edit 1 row's title (row i042)
    harness.server.update(issues, "i042", {
      ...initialIssues[41]!,
      title: "Edited #42",
    });
    await harness.flush();
    await Promise.resolve();

    // Exact incremental assertions!
    expect(successKeysRuns).toBe(0); // 0 successKeys() notifications!
    expect(handle.successKeys()).toBe(keysRefBeforeEdit); // Reference-stable!
    expect(sibling001Runs).toBe(0); // 0 sibling notifications!
    expect(sibling099Runs).toBe(0); // 0 sibling notifications!
    expect(target042Runs).toBe(1); // Exactly 1 target cell notification!
    expect(lastTargetTitle).toBe("Edited #42");
    expect(handle.stats().fullScans).toBe(0); // Zero full scans!

    // Removing i042 updates successKeys, notifies i042 cell to undefined, and reclaims its cell!
    harness.server.delete(issues, "i042");
    await harness.flush();
    await Promise.resolve();

    expect(successKeysRuns).toBe(1);
    expect(handle.successKeys().length).toBe(99);
    expect(handle.successKeys()).not.toContain("i042");
    expect(lastTargetTitle).toBe("");
    expect(sibling001Runs).toBe(0);
    expect(sibling099Runs).toBe(0);
    // Cell for i042 was reclaimed immediately!
    expect(handle.stats().retainedCells).toBe(2);

    // Also verify lazy `rows()` works accurately when finally read
    expect(handle.rows().length).toBe(99);
    expect(handle.rows().find((r) => r.id === "i001")?.title).toBe("Issue #1");

    disposeEffects();
    dispose();
    await harness.dispose();
  });

  it("distinguishes ready(), refreshing(), waiting(), confirmed empty 0 rows, terminal error(), and retry()", async () => {
    let mountAttempt = 0;
    const controllers: Array<ReturnType<typeof makeControlledMockView<{ id: string; title: string }>>> = [];

    const mockClient: SolidUivmClientLike = {
      mount<Row>() {
        mountAttempt++;
        if (mountAttempt === 1) {
          // Attempt 1: cold loading -> terminal initial failure (no previousSuccess!)
          const ctrl = makeControlledMockView<{ id: string; title: string }>([], true);
          controllers.push(ctrl);
          return ctrl.mounted as unknown as SolidMountedViewLike<Row>;
        }
        if (mountAttempt === 2) {
          // Attempt 2 (retry after failure): cold loading -> confirmed empty 0 rows!
          const ctrl = makeControlledMockView<{ id: string; title: string }>([], true);
          controllers.push(ctrl);
          return ctrl.mounted as unknown as SolidMountedViewLike<Row>;
        }
        // Attempt 3 (retry on ready view): revalidation while keeping previous usable rows!
        const ctrl = makeControlledMockView<{ id: string; title: string }>([], true);
        controllers.push(ctrl);
        return ctrl.mounted as unknown as SolidMountedViewLike<Row>;
      },
    };

    let handle!: ReturnType<typeof useView<{ id: string; title: string }>>;
    const dispose = createRoot((d) => {
      handle = useView<{ id: string; title: string }>("statusView", {
        client: mockClient,
        parkMs: 0,
      });
      return d;
    });

    // 1. Cold loading -> skeleton (`!ready() && !error()`)
    expect(handle.ready()).toBe(false);
    expect(handle.refreshing()).toBe(false);
    expect(handle.waiting()).toBe(false);
    expect(handle.error()).toBeUndefined();

    // 2. Terminal initial failure (all-failed view, no previousSuccess)
    const boom = new IvmAuthError({ message: "Forbidden view" });
    controllers[0]!.setEntry(
      "__err__",
      AsyncResult.failure(Cause.fail(boom)),
    );
    controllers[0]!.setLoading(false);
    flush();

    expect(handle.error()).toBe(boom);
    // Ends skeleton (`!ready() && !error()` is false) AND never mislabels as empty (`ready()` is false)!
    expect(handle.ready()).toBe(false);
    expect(!handle.ready() && !handle.error()).toBe(false);
    expect(handle.successKeys()).toEqual([]);
    expect(handle.allKeys()).toEqual(["__err__"]);

    // 3. retry() clears terminal error and loads confirmed empty (0 rows)
    handle.retry();
    flush();
    expect(mountAttempt).toBe(2);
    expect(handle.error()).toBeUndefined();
    expect(handle.ready()).toBe(false);

    controllers[1]!.setLoading(false);
    flush();
    // Confirmed empty 0 rows IS ready!
    expect(handle.ready()).toBe(true);
    expect(handle.error()).toBeUndefined();
    expect(handle.rows()).toEqual([]);
    expect(handle.count()).toBe(0);

    // 4. Insert row + optimistic waiting: true
    controllers[1]!.setEntry("r1", AsyncResult.success({ id: "r1", title: "Saved" }, { waiting: true }));
    flush();
    expect(handle.ready()).toBe(true);
    expect(handle.waiting()).toBe(true);
    expect(handle.refreshing()).toBe(false);
    expect(handle.row("r1").waiting()).toBe(true);

    controllers[1]!.setEntry("r1", AsyncResult.success({ id: "r1", title: "Saved" }, { waiting: false }));
    flush();
    expect(handle.waiting()).toBe(false);

    // 5. retry() on an already-ready view preserves previous usable result with refreshing() === true!
    handle.retry();
    flush();
    expect(mountAttempt).toBe(3);
    expect(handle.refreshing()).toBe(true);
    expect(handle.ready()).toBe(true);
    expect(handle.rows()).toEqual([{ id: "r1", title: "Saved" }]); // Previous usable result preserved!

    // Fresh retry settles with updated data
    controllers[2]!.setEntry("r1", AsyncResult.success({ id: "r1", title: "Fresh" }, { waiting: false }));
    controllers[2]!.setLoading(false);
    flush();

    expect(handle.refreshing()).toBe(false);
    expect(handle.ready()).toBe(true);
    expect(handle.rows()).toEqual([{ id: "r1", title: "Fresh" }]);

    dispose();
  });

  it("ref-counts shared cuts across sibling components: 1 server cut, releasing child 1 keeps child 2 live", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const routeTable = localSingleton("route", { projectId: "p1" });

    const projectIssuesView = defineView({
      name: "solidSharedCut",
      tables: { issues, route: routeTable },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const harness = createMemoryHarness({
      views: [projectIssuesView],
      tables: [issues],
      localTables: [routeTable],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "C-1", title: "First", status: "backlog", priority: "low", done: false },
        ],
      },
    });

    let child1!: ReturnType<typeof useView<typeof projectIssuesView>>;
    let child2!: ReturnType<typeof useView<typeof projectIssuesView>>;
    let disposeChild1!: () => void;
    let disposeChild2!: () => void;

    const disposeRoot = mountInProvider(harness.client, () => {
      createRoot((dc1) => {
        disposeChild1 = dc1;
        child1 = useView(projectIssuesView, {
          params: () => ({ projectId: "p1" }),
          parkMs: 0,
        });
      });
      createRoot((dc2) => {
        disposeChild2 = dc2;
        child2 = useView(projectIssuesView, {
          params: () => ({ projectId: "p1" }),
          parkMs: 0,
        });
      });
    });

    await harness.flush();
    await Promise.resolve();

    // Exactly ONE server cut & subscribe shared by both children!
    expect(harness.server.stats().subscribeCount).toBe(1);
    expect(harness.server.stats().activeCuts).toBe(1);
    expect(child1.mounted).toBe(child2.mounted);
    expect(child1.rows().map((r) => r.id)).toEqual(["i1"]);
    expect(child2.rows().map((r) => r.id)).toEqual(["i1"]);

    // Unmount child 1 -> child 2 stays 100% live!
    disposeChild1();
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(1);

    harness.server.insert(issues, {
      id: "i2",
      projectId: "p1",
      key: "C-2",
      title: "Second",
      status: "backlog",
      priority: "high",
      done: false,
    });
    await harness.flush();
    await Promise.resolve();

    expect(child2.rows().map((r) => r.id)).toEqual(["i1", "i2"]);

    // Unmount child 2 -> final release disposes cut cleanly!
    disposeChild2();
    disposeRoot();
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(0);

    await harness.dispose();
  });
});

// ---------------------------------------------------------------------------
// 3. useSurface & createContractRouteConfig (data-only, zero h renderer calls)
// ---------------------------------------------------------------------------

describe("@doeixd/uivm/solid — useSurface & createContractRouteConfig", () => {
  it("resolves Surface and RouteContract data-only (never calls h renderer) and shares cuts with child useView", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const filters = localSingleton("filters", { search: "", status: "all" as "all" | "backlog" | "done" });
    const routeTable = localSingleton("route", { projectId: "p1" });

    const projectIssuesView = defineView({
      name: "surfaceIssuesView",
      tables: { issues, route: routeTable },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const pingAction = defineAction<{ id: string }, { ok: boolean }>({ name: "pingIssue" });

    const hRendererSpy = vi.fn(() => {
      throw new Error("h renderer MUST NEVER be invoked by useSurface!");
    });

    const boardContract = route("/projects/:projectId/issues")
      .id("board")
      .views({ issues: projectIssuesView })
      .state({ filters })
      .actions({ ping: pingAction })
      .withSurface(hRendererSpy);

    const legacySurface = defineSurface(
      {
        views: { issues: projectIssuesView },
        state: { filters },
        actions: { ping: pingAction },
      },
      hRendererSpy,
    );

    const harness = createMemoryHarness({
      views: [projectIssuesView],
      tables: [issues],
      localTables: [routeTable, filters],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "B-1", title: "Board Item", status: "backlog", priority: "high", done: false },
        ],
      },
      server: {
        actions: [
          implementAction(pingAction, {
            handler: async () => ({ ok: true }),
          }),
        ],
      },
    });

    // 1. Test `createContractRouteConfig` lowers contract + JSX component preserving literal path!
    const FakeIssuesPage = () => null;
    const rawRouteCfg = createContractRouteConfig(boardContract, FakeIssuesPage);
    const _literalPath: "/projects/:projectId/issues" = rawRouteCfg.path;
    expect(_literalPath).toBe("/projects/:projectId/issues");
    expect(rawRouteCfg.component).toBe(FakeIssuesPage);
    expect(rawRouteCfg.views?.length).toBe(1);
    expect(rawRouteCfg.info.uivmContract).toBe(boardContract);
    expect(hRendererSpy).not.toHaveBeenCalled();

    const enrichedRoute = withUivmRoute(rawRouteCfg, {
      client: harness.client,
      routeTable,
    });
    expect(enrichedRoute.path).toBe("/projects/:projectId/issues");
    expect(typeof enrichedRoute.preload).toBe("function");

    // 2. Test `useSurface(boardContract)` + child `useView(projectIssuesView)` share 1 cut!
    let surf!: ReturnType<typeof useSurface>;
    let childView!: ReturnType<typeof useView<typeof projectIssuesView>>;

    const dispose = mountInProvider(harness.client, () => {
      surf = useSurface(boardContract, {
        params: () => ({ projectId: "p1" }),
        parkMs: 0,
      });
      childView = useView(projectIssuesView, {
        params: () => ({ projectId: "p1" }),
        parkMs: 0,
      });
    });

    await harness.flush();
    await Promise.resolve();

    expect(hRendererSpy).not.toHaveBeenCalled();
    expect(harness.server.stats().subscribeCount).toBe(1); // Shared cut across useSurface + child useView!
    expect(surf.views.issues.rows().map((r: Issue) => r.title)).toEqual(["Board Item"]);
    expect(childView.rows().map((r) => r.title)).toEqual(["Board Item"]);
    expect(surf.state.filters.get().search).toBe("");
    expect(surf.params()).toEqual({ projectId: "p1" });
    expect(surf.pending).toBeDefined();
    expect(surf.submissions).toBeDefined();

    const actionRes = await surf.actions.ping({ id: "i1" });
    expect(actionRes).toEqual({ ok: true });

    // Also test legacy `Surface` directly without calling its `render`
    let surf2!: ReturnType<typeof useSurface>;
    const dispose2 = createRoot((d) => {
      surf2 = useSurface(legacySurface, { client: harness.client, parkMs: 0 });
      return d;
    });
    await harness.flush();
    await Promise.resolve();
    expect(hRendererSpy).not.toHaveBeenCalled();
    expect(surf2.views.issues.rows().length).toBe(1);

    dispose2();
    dispose();
    await harness.dispose();
  });
});

// ---------------------------------------------------------------------------
// 4. createSolidForm — JSX spread props, hidden context, validation, draft retention, title-only reset
// ---------------------------------------------------------------------------

describe("@doeixd/uivm/solid — createSolidForm", () => {
  function makeQuickCreateDef() {
    // Minimal Drizzle-like table descriptor consumed by `fromDrizzle`
    const drizzleIssues = {
      [Symbol.for("drizzle:Name")]: "issues",
      [Symbol.for("drizzle:Columns")]: {
        id: { name: "id", dataType: "string", columnType: "SQLiteText", primary: true, notNull: true },
        projectId: { name: "project_id", dataType: "string", columnType: "SQLiteText", notNull: true },
        title: { name: "title", dataType: "string", columnType: "SQLiteText", notNull: true },
        priority: {
          name: "priority",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
          enumValues: ["low", "medium", "high"] as const,
          hasDefault: true,
          default: "medium",
        },
      },
    } as any;

    const model = fromDrizzle({ issues: drizzleIssues }).configure({
      entities: {
        issues: {
          publish: {
            read: ["id", "projectId", "title", "priority"],
            create: ["title", "priority"],
            patch: ["title", "priority"],
          },
          fields: {
            title: {
              label: "Issue title",
              placeholder: "Describe the issue...",
              trim: true,
              minLength: 3,
              maxLength: 120,
            },
            priority: {
              label: "Priority",
              control: "select",
            },
          },
        },
      },
    });

    return model.form("issues", {
      name: "issue",
      mode: "create",
      fields: {
        title: true,
        priority: true,
      },
      context: ["projectId"],
      reset: { title: "" },
    });
  }

  it("exposes native JSX form/context/field props, validates, retains draft on failure, and resets only title on success", async () => {
    const quickCreate = makeQuickCreateDef();
    const [projectId, setProjectId] = createSignal("p-core");

    let draftState = { title: "", priority: "medium" as "low" | "medium" | "high" };
    const draftStore = {
      get: () => draftState,
      set: (patch: Partial<typeof draftState>) => {
        draftState = { ...draftState, ...patch };
      },
    };

    let shouldFail = true;
    const submitted: Array<{ input: unknown; context: unknown }> = [];

    let form!: ReturnType<typeof createSolidForm<typeof quickCreate>>;
    const dispose = createRoot((d) => {
      const headless = createForm(quickCreate, {
        context: { projectId: () => projectId() },
        draft: draftStore,
        submit: async ({ input, context }) => {
          submitted.push({ input, context });
          if (shouldFail) throw new Error("Server temporarily unavailable");
          return { id: "new-1", ...input };
        },
      });
      form = createSolidForm(headless, { owned: true });
      return d;
    });

    // Root form props & hidden context input props
    const rootProps = form.props();
    expect(rootProps.action).toBe("/api/uivm/form/issue");
    expect(rootProps.method).toBe("post");
    expect(rootProps.noValidate).toBe(true);
    expect(typeof rootProps.onSubmit).toBe("function");

    expect(form.context.projectId.props()).toEqual({
      type: "hidden",
      name: "projectId",
      value: "p-core",
    });

    // Hidden context input reacts to signal change!
    setProjectId("p-sync");
    flush();
    expect(form.context.projectId.props()).toEqual({
      type: "hidden",
      name: "projectId",
      value: "p-sync",
    });

    // Field JSX spread props
    const { title, priority } = form.fields;
    expect(title.props().name).toBe("title");
    expect(title.props()["aria-invalid"]).toBe("false");
    expect(title.props()["aria-describedby"]).toBeUndefined();
    expect(priority.props().name).toBe("priority");
    expect(priority.props().value).toBe("medium");

    // Simulate JSX onInput / onChange events
    title.props().onInput?.({ currentTarget: { value: "ab" } } as unknown as Event);
    priority.props().onChange?.({ currentTarget: { value: "high" } } as unknown as Event);
    flush();

    expect(title.value()).toBe("ab");
    expect(priority.value()).toBe("high");

    // Validation failure (< 3 chars)
    const invalidRes = await form.submit();
    flush();
    expect(invalidRes.ok).toBe(false);
    expect(title.error()).toMatch(/at least 3/i);
    expect(title.props()["aria-invalid"]).toBe("true");
    expect(title.props()["aria-describedby"]).toBe(title.errorId);
    expect(form.error()).toMatch(/at least 3/i);

    // Fix title -> field error clears, submit fails on server -> draft MUST be retained!
    title.props().onInput?.({ currentTarget: { value: "Fix cache invalidation" } } as unknown as Event);
    flush();
    expect(title.error()).toBeUndefined();

    const failRes = await form.submit();
    flush();
    expect(failRes.ok).toBe(false);
    expect(form.error()).toBe("Server temporarily unavailable");
    expect(title.value()).toBe("Fix cache invalidation");
    expect(priority.value()).toBe("high");
    expect(draftState.title).toBe("Fix cache invalidation");
    expect(draftState.priority).toBe("high");

    // Retry with server succeeding -> title-only reset (keeps priority: "high"!)
    shouldFail = false;
    const preventDefault = vi.fn();
    form.props().onSubmit({ preventDefault } as unknown as Event);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10));
    flush();

    expect(form.submitting()).toBe(false);
    expect(form.error()).toBeUndefined();
    expect(title.value()).toBe(""); // Title reset!
    expect(priority.value()).toBe("high"); // Priority preserved!
    expect(submitted[submitted.length - 1]).toEqual({
      input: { title: "Fix cache invalidation", priority: "high" },
      context: { projectId: "p-sync" },
    });

    dispose();
  });

  it("also instantiates directly from a ModelFormDef without requiring createForm", async () => {
    const quickCreate = makeQuickCreateDef();
    let captured: unknown;

    let form!: ReturnType<typeof createSolidForm<typeof quickCreate>>;
    const dispose = createRoot((d) => {
      form = createSolidForm(quickCreate, {
        context: { projectId: () => "p-direct" },
        submit: async ({ input, context }) => {
          captured = { input, context };
          return { ok: true };
        },
      });
      return d;
    });

    form.fields.title.set("Direct solid form");
    form.fields.priority.set("low");
    flush();

    const res = await form.submit();
    flush();
    expect(res.ok).toBe(true);
    expect(captured).toEqual({
      input: { title: "Direct solid form", priority: "low" },
      context: { projectId: "p-direct" },
    });
    expect(form.fields.title.value()).toBe("");
    expect(form.fields.priority.value()).toBe("low");

    dispose();
  });
});

// ---------------------------------------------------------------------------
// 5. Comment 2 §8 Pulse Backlog-Filter Rejection Stress Test
// ---------------------------------------------------------------------------

describe("@doeixd/uivm/solid — Comment 2 §8 Pulse backlog-filter rejection stress test", () => {
  it("tracks pending & error at page level after optimistic row leaves filtered list (disposing row owner), restores exact position + concurrent title edit on rejection, and avoids duplicate writes/removals on success", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const filters = localSingleton("filters", { status: "backlog" as "all" | "backlog" | "done" });
    const db = createDb({ issues, filters });

    const allIssuesView = defineView({
      name: "pulseIssues",
      tables: { issues },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const filteredIssuesView = defineDerivedView({
      name: "pulseFilteredIssues",
      from: allIssuesView,
      state: { filters },
      filter: (row, ctx) => ctx.filters.status === "all" || row.status === ctx.filters.status,
    });

    const commands = defineCommands(db, ({ a, command: defCmd }) => ({
      setDone: defCmd<{ readonly id: string; readonly done: boolean }, void>({
        affects: ({ input, q }) => [
          q.issues.byId(input.id).field("status"),
          q.issues.byId(input.id).field("done"),
        ],
        run: ({ id, done }) =>
          a.issues.patch({
            id,
            changes: {
              done,
              status: done ? "done" : "backlog",
            },
          }),
      }),
    }));

    let rejectDoneMutation = true;
    let serverUpdateCalls = 0;

    // Gate server delivery so we can inspect the in-flight optimistic window deterministically!
    let holdMessages = false;
    const heldMessages: Array<() => void> = [];

    const harness = createMemoryHarness({
      views: [allIssuesView],
      tables: db,
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "PLS-1", title: "First", status: "backlog", priority: "low", done: false },
          { id: "i2", projectId: "p1", key: "PLS-2", title: "Second", status: "backlog", priority: "high", done: false },
          { id: "i3", projectId: "p1", key: "PLS-3", title: "Third", status: "backlog", priority: "medium", done: false },
        ],
      },
      server: {
        authorize: ({ table: tbl, op, row }) => {
          if (tbl === "issues" && op === "update") {
            serverUpdateCalls++;
            if (rejectDoneMutation && (row as Partial<Issue> | undefined)?.status === "done") {
              return false; // Force server rejection!
            }
          }
          return true;
        },
      },
    });

    // Wrap transport.client.send to pause/release client->server mutations on demand
    const origSend = harness.transport.client.send.bind(harness.transport.client);
    harness.transport.client.send = (msg: any) => {
      if (holdMessages && (msg?.type === "mutate" || msg?.type === "mutateBatch")) {
        heldMessages.push(() => origSend(msg));
        return;
      }
      origSend(msg);
    };

    const setDone = bindCommand(harness.client, commands.setDone);
    const boardSurface = defineSurface(
      {
        views: { filtered: filteredIssuesView },
        state: { filters },
      },
      () => null,
    );

    // Track per-row Solid owner creation & disposal (simulating `<For each={filtered.successKeys()}>`)
    const mountedRowOwners = new Map<string, () => void>();
    const disposedRowIds: string[] = [];

    let page!: ReturnType<typeof useSurface>;
    let pagePendingStatusForI2 = false;
    let pageErrorForI2: unknown = undefined;

    const disposePage = mountInProvider(harness.client, () => {
      const pageOwner = getOwner();
      page = useSurface(boardSurface, { parkMs: 0 });
      const filtered = page.views.filtered;

      // Maintain a Solid child owner per visible key (exact equivalent of `<For>`)
      createEffect(
        () => filtered.successKeys(),
        (keys) => {
          const keySet = new Set(keys);
          for (const [existingKey, disposeRow] of [...mountedRowOwners]) {
            if (!keySet.has(existingKey)) {
              disposeRow();
              mountedRowOwners.delete(existingKey);
            }
          }
          for (const key of keys) {
            if (!mountedRowOwners.has(key)) {
              runWithOwner(pageOwner, () => {
                createRoot((disposeRow) => {
                  mountedRowOwners.set(key, disposeRow);
                  const cell = filtered.row(key);
                  createEffect(() => cell.value()?.title, () => {});
                  onCleanup(() => {
                    disposedRowIds.push(key);
                  });
                });
              });
            }
          }
        },
      );

      // Page-level reactive pending & error tracker (lives OUTSIDE individual row owners!)
      createEffect(
        () => page.pending.field(issues, "i2", "status"),
        (isPending) => {
          pagePendingStatusForI2 = Boolean(isPending);
        },
      );
      createEffect(
        () => page.submissions.forRow(issues, "i2")?.error(),
        (err) => {
          pageErrorForI2 = err;
        },
      );
    });

    await harness.flush();
    await Promise.resolve();
    flush();

    expect(page.views.filtered.successKeys()).toEqual(["i1", "i2", "i3"]);
    expect([...mountedRowOwners.keys()]).toEqual(["i1", "i2", "i3"]);

    // --- PHASE 1: Optimistic done on backlog issue i2 + concurrent title edit + server rejection ---
    holdMessages = true;
    const rejectedReceipt = setDone({ id: "i2", done: true });
    // Suppress unhandled promise rejection on receipt while still asserting its error!
    rejectedReceipt.settled.catch(() => {});

    await Promise.resolve();
    flush();

    // 1. i2 leaves the filtered backlog list optimistically AND its row owner is disposed!
    expect(page.views.filtered.successKeys()).toEqual(["i1", "i3"]);
    expect(disposedRowIds).toEqual(["i2"]);
    expect(mountedRowOwners.has("i2")).toBe(false);

    // 2. Page-level tracker STILL knows about the command AFTER the row owner disposed!
    expect(page.pending.field(issues, "i2", "status")).toBe(true);
    expect(pagePendingStatusForI2).toBe(true);
    expect(page.submissions.forRow(issues, "i2")?.phase()).toMatch(/applied|queued|sent/);

    // 3. Concurrent title edit on i2 arrives on the server while setDone is in flight!
    harness.server.update(issues, "i2", {
      id: "i2",
      projectId: "p1",
      key: "PLS-2",
      title: "Concurrent Title Survives",
      status: "backlog",
      priority: "high",
      done: false,
    });
    await harness.flush();

    // Release the held setDone mutation -> server rejects it!
    holdMessages = false;
    for (const release of heldMessages.splice(0)) release();
    await harness.flush();
    await Promise.resolve();
    flush();

    // 4. On rejection:
    //    - i2 reappears at its EXACT original position (between i1 and i3!)
    //    - Visible error reported at page level
    //    - Pending clears to false
    //    - Concurrent title edit SURVIVES!
    expect(page.views.filtered.successKeys()).toEqual(["i1", "i2", "i3"]);
    expect(page.views.filtered.row("i2").value()?.title).toBe("Concurrent Title Survives");
    expect(page.views.filtered.row("i2").value()?.status).toBe("backlog");
    expect(page.views.filtered.row("i2").value()?.done).toBe(false);
    expect(page.pending.field(issues, "i2", "status")).toBe(false);
    expect(pagePendingStatusForI2).toBe(false);
    expect(page.submissions.forRow(issues, "i2")?.phase()).toBe("rejected");
    expect(page.submissions.forRow(issues, "i2")?.error()).toBeDefined();
    expect(pageErrorForI2).toBeDefined();

    // --- PHASE 2: Repeat with server success & authoritative echo ---
    rejectDoneMutation = false;
    const updatesBeforeSuccess = serverUpdateCalls;
    disposedRowIds.length = 0;

    const okReceipt = setDone({ id: "i2", done: true });
    await okReceipt.settled;
    await harness.flush();
    await Promise.resolve();
    flush();

    // Exactly 1 server write (no duplicate write!) and exactly 1 row removal (no repeated removal!)
    expect(serverUpdateCalls - updatesBeforeSuccess).toBe(1);
    expect(disposedRowIds).toEqual(["i2"]);
    expect(page.views.filtered.successKeys()).toEqual(["i1", "i3"]);
    expect(page.pending.field(issues, "i2", "status")).toBe(false);
    expect(okReceipt.phase()).toBe("reconciled");
    expect(okReceipt.error()).toBeUndefined();

    // Clean up child row owners & page
    for (const disposeRow of mountedRowOwners.values()) disposeRow();
    mountedRowOwners.clear();
    disposePage();
    await harness.dispose();
  });

  it("useIvmView in solid-router.ts preserves 100% backwards compatibility while exposing incremental row() / successKeys()", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const allIssuesView = defineView({
      name: "routerCompatView",
      tables: { issues },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const harness = createMemoryHarness({
      views: [allIssuesView],
      tables: [issues],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "R-1", title: "Router One", status: "backlog", priority: "low", done: false },
          { id: "i2", projectId: "p1", key: "R-2", title: "Router Two", status: "backlog", priority: "high", done: false },
        ],
      },
    });

    let handle!: ReturnType<typeof useIvmView<Issue>>;
    const dispose = createRoot((d) => {
      handle = useIvmView<Issue>(harness.client, allIssuesView, { parkMs: 0 });
      return d;
    });

    await harness.flush();
    await Promise.resolve();

    expect(handle.rows().map((r) => r.id)).toEqual(["i1", "i2"]);
    expect(handle.entries().length).toBe(2);
    expect(handle.value()?.title).toBe("Router One");
    expect(handle.count()).toBe(2);
    expect(handle.waiting()).toBe(false);
    expect(handle.ready()).toBe(true);
    expect(handle.successKeys()).toEqual(["i1", "i2"]);
    expect(handle.row("i2").value()?.title).toBe("Router Two");

    dispose();
    await harness.dispose();
  });
});

// ---------------------------------------------------------------------------
// 6. Hardening & Edge-Case Tests (pre-arrival row(), out-of-order params,
//    keepPreviousData, pool parkMs & client.dispose, nested providers,
//    useSurface derived values/services, form inputs, router contract bridge)
// ---------------------------------------------------------------------------

describe("@doeixd/uivm/solid — hardening & edge cases", () => {
  it("pre-arrival row(key) updates reactively when key arrives, reclaims cell on remove, wakes on re-insert, and never leaks unobserved absent keys", () => {
    const ctrl = makeControlledMockView<{ id: string; title: string }>([], true);
    const mockClient: SolidUivmClientLike = {
      mount: () => ctrl.mounted as any,
    };

    let useViewHandle!: ReturnType<typeof useView<{ id: string; title: string }>>;
    let adaptedHandle!: ReturnType<typeof adaptMountedView<{ id: string; title: string }>>;

    const seenUseView: Array<string | undefined> = [];
    const seenAdapted: Array<string | undefined> = [];
    let preArrivalAdaptedCell!: ReturnType<typeof adaptedHandle.row>;
    let disposeEffects!: () => void;

    const disposeViews = createRoot((d) => {
      useViewHandle = useView<{ id: string; title: string }>("futureView", {
        client: mockClient,
        parkMs: 0,
      });
      adaptedHandle = adaptMountedView(ctrl.mounted);
      preArrivalAdaptedCell = adaptedHandle.row("k-future");

      createRoot((de) => {
        disposeEffects = de;
        const uvCell = useViewHandle.row("k-future");
        createEffect(
          () => uvCell.value()?.title,
          (t) => {
            seenUseView.push(t);
          },
        );
        createEffect(
          () => preArrivalAdaptedCell.value()?.title,
          (t) => {
            seenAdapted.push(t);
          },
        );
      });
      return d;
    });
    flush();

    expect(seenUseView).toEqual([undefined]);
    expect(seenAdapted).toEqual([undefined]);
    expect(preArrivalAdaptedCell.value()).toBeUndefined();
    expect(useViewHandle.stats().retainedCells).toBe(0);
    expect(adaptedHandle.stats().retainedCells).toBe(0);

    // Probing many absent keys outside owners must NOT inflate retainedCells
    for (let i = 0; i < 200; i++) {
      expect(useViewHandle.row(`missing-${i}`).value()).toBeUndefined();
      expect(adaptedHandle.row(`missing-${i}`).value()).toBeUndefined();
    }
    expect(useViewHandle.stats().retainedCells).toBe(0);
    expect(adaptedHandle.stats().retainedCells).toBe(0);

    // Key arrives via delta -> BOTH pre-arrival cells MUST update!
    ctrl.setEntry(
      "k-future",
      AsyncResult.success({ id: "k-future", title: "Arrived!" }, { waiting: false }),
    );
    ctrl.setLoading(false);
    flush();

    expect(seenUseView).toEqual([undefined, "Arrived!"]);
    expect(seenAdapted).toEqual([undefined, "Arrived!"]);
    expect(preArrivalAdaptedCell.value()?.title).toBe("Arrived!");
    expect(useViewHandle.stats().retainedCells).toBe(1);
    expect(adaptedHandle.stats().retainedCells).toBe(1);

    // Remove key -> notifies undefined AND immediately reclaims from retainedCells!
    ctrl.removeKey("k-future");
    flush();

    expect(seenUseView).toEqual([undefined, "Arrived!", undefined]);
    expect(seenAdapted).toEqual([undefined, "Arrived!", undefined]);
    expect(useViewHandle.stats().retainedCells).toBe(0);
    expect(adaptedHandle.stats().retainedCells).toBe(0);

    // Re-insert key while effect is still mounted -> wakes up cleanly!
    ctrl.setEntry(
      "k-future",
      AsyncResult.success({ id: "k-future", title: "Returned!" }, { waiting: false }),
    );
    flush();

    expect(seenUseView).toEqual([undefined, "Arrived!", undefined, "Returned!"]);
    expect(seenAdapted).toEqual([undefined, "Arrived!", undefined, "Returned!"]);
    expect(useViewHandle.stats().retainedCells).toBe(1);

    disposeEffects();
    disposeViews();
  });

  it("ignores out-of-order settlement (A -> B -> C where A and B settle after C) and disposes stale generations", () => {
    const byProject = new Map<
      string,
      ReturnType<typeof makeControlledMockView<{ id: string; projectId: string }>>
    >();
    const mockClient: SolidUivmClientLike = {
      mount<Row>(_v: any, opts?: { readonly params?: Readonly<Record<string, unknown>> }) {
        const pid = String(opts?.params?.projectId ?? "A");
        const ctrl = makeControlledMockView<{ id: string; projectId: string }>([], true);
        byProject.set(pid, ctrl);
        return ctrl.mounted as unknown as SolidMountedViewLike<Row>;
      },
    };

    const [pid, setPid] = createSignal("A");
    let handle!: ReturnType<typeof useView<{ id: string; projectId: string }>>;

    const dispose = createRoot((d) => {
      handle = useView<{ id: string; projectId: string }>("oooView", {
        client: mockClient,
        params: () => ({ projectId: pid() }),
        parkMs: 0,
      });
      return d;
    });
    flush();

    // Rapid A -> B -> C before any settle
    setPid("B");
    flush();
    setPid("C");
    flush();

    const ctrlA = byProject.get("A")!;
    const ctrlB = byProject.get("B")!;
    const ctrlC = byProject.get("C")!;

    // Stale A & B were already disposed on switch!
    expect(ctrlA.disposeCount).toBe(1);
    expect(ctrlB.disposeCount).toBe(1);
    expect(ctrlC.disposeCount).toBe(0);

    // C settles first
    ctrlC.setEntry("c1", AsyncResult.success({ id: "c1", projectId: "C" }));
    ctrlC.setLoading(false);
    flush();

    expect(handle.ready()).toBe(true);
    expect(handle.refreshing()).toBe(false);
    expect(handle.rows()).toEqual([{ id: "c1", projectId: "C" }]);

    // Late out-of-order emissions from A & B MUST be completely ignored!
    ctrlA.setEntry("a1", AsyncResult.success({ id: "a1", projectId: "A" }));
    ctrlA.setLoading(false);
    ctrlB.setEntry("b1", AsyncResult.success({ id: "b1", projectId: "B" }));
    ctrlB.setLoading(false);
    flush();

    expect(handle.rows()).toEqual([{ id: "c1", projectId: "C" }]);
    expect(handle.ready()).toBe(true);

    dispose();
    expect(ctrlC.disposeCount).toBe(1);
  });

  it("drops retained rows and cancels pending work when the client changes", () => {
    const first = makeControlledMockView([["x", AsyncResult.success("first")]]);
    const pending = makeControlledMockView<string>([], true);
    const next = makeControlledMockView<string>([], true);
    const a = { mount: vi.fn().mockReturnValueOnce(first.mounted).mockReturnValueOnce(pending.mounted) };
    const b = { mount: vi.fn().mockReturnValue(next.mounted) };
    const [current, change] = createSignal(a);
    const [project, select] = createSignal("one");
    const hooks = createSolidHooks(current);
    const { list, stop } = createRoot(stop => ({
      list: hooks.useView("tasks", { params: { project }, keepPreviousData: true, parkMs: 5000 }),
      stop,
    }));
    flush();
    const row = list.row("x");
    select("two");
    flush();
    expect(list.refreshing()).toBe(true);
    expect(row.value()).toBe("first");
    change(b);
    flush();
    expect(first.disposeCount).toBe(1);
    expect(pending.disposeCount).toBe(1);
    expect(row.value()).toBeUndefined();
    expect(list.refreshing()).toBe(false);
    pending.setEntry("x", AsyncResult.success("stale"));
    pending.setLoading(false);
    flush();
    expect(row.value()).toBeUndefined();
    next.setEntry("x", AsyncResult.success("next"));
    next.setLoading(false);
    flush();
    expect(row.value()).toBe("next");
    list.dispose({ parkMs: 0 });
    stop();
    expect(next.disposeCount).toBe(1);
  });

  it("keepPreviousData: true preserves previous rows while refreshing() is true and transitions cleanly on both settle and error", () => {
    const byProject = new Map<
      string,
      ReturnType<typeof makeControlledMockView<{ id: string; projectId: string }>>
    >();
    const mockClient: SolidUivmClientLike = {
      mount<Row>(_v: any, opts?: { readonly params?: Readonly<Record<string, unknown>> }) {
        const pid = String(opts?.params?.projectId ?? "A");
        const ctrl = makeControlledMockView<{ id: string; projectId: string }>([], true);
        byProject.set(pid, ctrl);
        return ctrl.mounted as unknown as SolidMountedViewLike<Row>;
      },
    };

    const [pid, setPid] = createSignal("A");
    let handle!: ReturnType<typeof useView<{ id: string; projectId: string }>>;

    const dispose = createRoot((d) => {
      handle = useView<{ id: string; projectId: string }>("keepPrevView", {
        client: mockClient,
        params: () => ({ projectId: pid() }),
        keepPreviousData: true,
        parkMs: 0,
      });
      return d;
    });
    flush();

    // Settle Project A
    const ctrlA = byProject.get("A")!;
    ctrlA.setEntry("a1", AsyncResult.success({ id: "a1", projectId: "A" }));
    ctrlA.setLoading(false);
    flush();

    expect(handle.ready()).toBe(true);
    expect(handle.refreshing()).toBe(false);
    expect(handle.rows()).toEqual([{ id: "a1", projectId: "A" }]);

    // Switch A -> B: A rows MUST stay visible while refreshing() === true!
    setPid("B");
    flush();

    const ctrlB = byProject.get("B")!;
    expect(handle.refreshing()).toBe(true);
    expect(handle.ready()).toBe(true);
    expect(handle.rows()).toEqual([{ id: "a1", projectId: "A" }]);
    expect(ctrlA.disposeCount).toBe(0);

    // B settles with new rows -> switches to B and disposes A!
    ctrlB.setEntry("b1", AsyncResult.success({ id: "b1", projectId: "B" }));
    ctrlB.setLoading(false);
    flush();

    expect(handle.refreshing()).toBe(false);
    expect(handle.ready()).toBe(true);
    expect(handle.rows()).toEqual([{ id: "b1", projectId: "B" }]);
    expect(ctrlA.disposeCount).toBe(1);

    // Switch B -> C where C errors!
    setPid("C");
    flush();

    const ctrlC = byProject.get("C")!;
    expect(handle.refreshing()).toBe(true);
    expect(handle.rows()).toEqual([{ id: "b1", projectId: "B" }]);

    const err = new IvmAuthError({ message: "Project C forbidden" });
    ctrlC.setEntry("__err__", AsyncResult.failure(Cause.fail(err)));
    ctrlC.setLoading(false);
    flush();

    expect(handle.refreshing()).toBe(false);
    expect(handle.ready()).toBe(false);
    expect(handle.error()).toBe(err);
    expect(handle.rows()).toEqual([]);
    expect(ctrlB.disposeCount).toBe(1);

    dispose();
    expect(ctrlC.disposeCount).toBe(1);
  });

  it("retry() on a synchronously ready view disposes the previous mount without leaking", () => {
    const controllers: Array<ReturnType<typeof makeControlledMockView<{ id: string }>>> = [];
    const mockClient: SolidUivmClientLike = {
      mount<Row>() {
        const idx = controllers.length + 1;
        const ctrl = makeControlledMockView<{ id: string }>(
          [[`r${idx}`, AsyncResult.success({ id: `r${idx}` })]],
          false,
        );
        controllers.push(ctrl);
        return ctrl.mounted as unknown as SolidMountedViewLike<Row>;
      },
    };

    let handle!: ReturnType<typeof useView<{ id: string }>>;
    const dispose = createRoot((d) => {
      handle = useView<{ id: string }>("syncRetryView", { client: mockClient, parkMs: 0 });
      return d;
    });

    expect(handle.ready()).toBe(true);
    expect(handle.rows()).toEqual([{ id: "r1" }]);

    handle.retry();
    flush();

    expect(controllers.length).toBe(2);
    expect(controllers[0]!.disposeCount).toBe(1); // Previous mount MUST be disposed!
    expect(handle.rows()).toEqual([{ id: "r2" }]);

    dispose();
    expect(controllers[1]!.disposeCount).toBe(1);
  });

  it("shared mount pool honors mixed parkMs (0 vs 30_000) and cleans up safely when client.dispose() fires while mounted", () => {
    const ctrl = makeControlledMockView<{ id: string }>(
      [["r1", AsyncResult.success({ id: "r1" })]],
      false,
    );
    const parked: Array<{ mounted: unknown; ttlMs?: number; maxParked?: number }> = [];
    const disposeHooks: Array<() => void> = [];

    const mockClient: SolidUivmClientLike = {
      mount: () => ctrl.mounted as any,
      park(mounted, opts) {
        parked.push({ mounted, ttlMs: opts?.ttlMs, maxParked: opts?.maxParked });
      },
      onDispose(fn) {
        disposeHooks.push(fn);
      },
      dispose() {
        for (const fn of disposeHooks.splice(0)) fn();
      },
    };

    let disposeC1!: () => void;
    let disposeC2!: () => void;
    let h1!: ReturnType<typeof useView<{ id: string }>>;
    let h2!: ReturnType<typeof useView<{ id: string }>>;

    createRoot((d1) => {
      disposeC1 = d1;
      h1 = useView<{ id: string }>("mixedPark", {
        client: mockClient,
        params: { p: "1" },
        parkMs: 0,
      });
    });
    createRoot((d2) => {
      disposeC2 = d2;
      h2 = useView<{ id: string }>("mixedPark", {
        client: mockClient,
        params: { p: "1" },
        parkMs: 30_000,
      });
    });

    expect(h1.mounted).toBe(h2.mounted);

    // Consumer 1 (parkMs: 0) unmounts -> mount MUST stay alive for Consumer 2!
    disposeC1();
    expect(ctrl.disposeCount).toBe(0);
    expect(parked.length).toBe(0);

    // Consumer 2 (parkMs: 30_000) unmounts -> parks with ttlMs: 30_000!
    disposeC2();
    expect(ctrl.disposeCount).toBe(0);
    expect(parked.length).toBe(1);
    expect(parked[0]!.ttlMs).toBe(30_000);

    // Now mount again, trigger retry() (bypassPool: true), then call client.dispose() while mounted
    let disposeC3!: () => void;
    let h3!: ReturnType<typeof useView<{ id: string }>>;
    createRoot((d3) => {
      disposeC3 = d3;
      h3 = useView<{ id: string }>("afterDispose", { client: mockClient, parkMs: 0 });
    });
    h3.retry();
    flush();

    expect(() => mockClient.dispose?.()).not.toThrow();
    // Unmounting after client.dispose() must be a safe no-op (no throw, no double-dispose)
    expect(() => disposeC3()).not.toThrow();
  });

  it("nested <UivmProvider> overrides outer client without clobbering sibling consumers", () => {
    let outerDisposed = 0;
    let innerDisposed = 0;
    const outerClient: SolidUivmClientLike = {
      mount: () => makeControlledMockView([]).mounted,
      dispose() {
        outerDisposed++;
      },
    };
    const innerClient: SolidUivmClientLike = {
      mount: () => makeControlledMockView([]).mounted,
      dispose() {
        innerDisposed++;
      },
    };

    let beforeClient: SolidUivmClientLike | undefined;
    let insideInnerClient: SolidUivmClientLike | undefined;
    let afterClient: SolidUivmClientLike | undefined;
    let disposeInner!: () => void;

    const disposeOuter = mountInProvider(outerClient, () => {
      beforeClient = useClient();
      const parentOwner = getOwner();
      runWithOwner(parentOwner, () => {
        disposeInner = createRoot((di) => {
          const innerTree = UivmProvider({
            client: innerClient,
            owned: true,
            children: () => {
              insideInnerClient = useClient();
              return null;
            },
          });
          createEffect(() => innerTree(), () => {});
          return di;
        });
      });
      afterClient = useClient();
    });
    flush();

    expect(beforeClient).toBe(outerClient);
    expect(insideInnerClient).toBe(innerClient);
    expect(afterClient).toBe(outerClient);

    disposeInner();
    expect(innerDisposed).toBe(1);
    expect(outerDisposed).toBe(0);

    disposeOuter();
    expect(outerDisposed).toBe(0); // outer was borrowed (`owned: false`)
  });

  it("useSurface rebinds reactive params across derived views, derived values, and singletons, releases old cuts, and never leaks on missing service", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const routeTable = localSingleton("route", { projectId: "p1" });
    const filters = localSingleton("filters", { onlyHigh: false });
    const AnalyticsTag = service<{ track(ev: string): void }>("Analytics");

    const projectIssuesView = defineView({
      name: "surfReactiveIssues",
      tables: { issues, route: routeTable },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const filteredIssues = defineDerivedView({
      name: "surfFiltered",
      from: projectIssuesView,
      state: { filters },
      filter: (row, ctx) => !ctx.filters.onlyHigh || row.priority === "high",
    });

    const totalCount = defineDerivedValue({
      name: "surfTotalCount",
      from: { issues: projectIssuesView },
      state: { filters },
      compute: ({ issues: rows, filters: f }) =>
        rows.filter((r) => !f.onlyHigh || r.priority === "high").length,
    });

    const boardSurface = defineSurface(
      {
        views: { issues: projectIssuesView, filtered: filteredIssues },
        values: { totalCount },
        state: { filters },
        services: { analytics: AnalyticsTag },
      },
      () => {
        throw new Error("render must not be called");
      },
    );

    const harness = createMemoryHarness({
      views: [projectIssuesView],
      tables: [issues],
      localTables: [routeTable, filters],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "P1-1", title: "One", status: "backlog", priority: "high", done: false },
          { id: "i2", projectId: "p1", key: "P1-2", title: "Two", status: "backlog", priority: "low", done: false },
          { id: "i3", projectId: "p2", key: "P2-1", title: "Three", status: "backlog", priority: "high", done: false },
        ],
      },
    });

    // 1. Missing required service MUST throw without leaking any server cuts!
    expect(() => {
      createRoot((d) => {
        try {
          useSurface(boardSurface, { client: harness.client, parkMs: 0 });
        } finally {
          d();
        }
      });
    }).toThrow(/Missing required service/i);
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(0);

    // 2. Reactive params + derived views + derived values + singletons
    const [pid, setPid] = createSignal("p1");
    let surf!: ReturnType<typeof useSurface>;
    const observedCounts: number[] = [];

    const dispose = mountInProvider(harness.client, () => {
      surf = useSurface(boardSurface, {
        params: () => ({ projectId: pid() }),
        services: { analytics: { track: () => {} } },
        parkMs: 0,
      });
      createEffect(
        () => surf.values.totalCount(),
        (n) => {
          observedCounts.push(n);
        },
      );
    });

    await harness.flush();
    await Promise.resolve();
    flush();

    expect(surf.views.issues.rows().map((r: Issue) => r.id)).toEqual(["i1", "i2"]);
    expect(surf.views.filtered.rows().map((r: Issue) => r.id)).toEqual(["i1", "i2"]);
    expect(surf.values.totalCount()).toBe(2);
    const cutsOnP1 = harness.server.stats().activeCuts;

    // Toggle singleton filter -> derived view & derived value update reactively!
    surf.state.filters.set({ onlyHigh: true });
    await Promise.resolve();
    flush();

    expect(surf.views.filtered.rows().map((r: Issue) => r.id)).toEqual(["i1"]);
    expect(surf.values.totalCount()).toBe(1);

    // Switch reactive params p1 -> p2 -> views, derived views, AND derived values switch AND all p1 cuts are released!
    surf.state.filters.set({ onlyHigh: false });
    setPid("p2");
    flush();
    await harness.flush();
    await Promise.resolve();
    flush();

    expect(surf.views.issues.rows().map((r: Issue) => r.id)).toEqual(["i3"]);
    expect(surf.views.filtered.rows().map((r: Issue) => r.id)).toEqual(["i3"]);
    expect(surf.values.totalCount()).toBe(1);
    expect(observedCounts[observedCounts.length - 1]).toBe(1);
    // All p1 cuts were released when params switched to p2 (no cut accumulation!)
    expect(harness.server.stats().activeCuts).toBe(cutsOnP1);

    dispose();
    await harness.flush();
    expect(harness.server.stats().activeCuts).toBe(0);
    await harness.dispose();
  });

  it("createSolidForm supports text/checkbox/select/number .props(), dirty/touched, reset(), async pending deduplication, and server validation rejection", async () => {
    const drizzleTasks = {
      [Symbol.for("drizzle:Name")]: "tasks",
      [Symbol.for("drizzle:Columns")]: {
        id: { name: "id", dataType: "string", columnType: "SQLiteText", primary: true, notNull: true },
        title: { name: "title", dataType: "string", columnType: "SQLiteText", notNull: true },
        points: { name: "points", dataType: "number", columnType: "SQLiteInteger", notNull: false },
        urgent: { name: "urgent", dataType: "boolean", columnType: "SQLiteBoolean", notNull: true, hasDefault: true, default: false },
        priority: {
          name: "priority",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
          enumValues: ["low", "medium", "high"] as const,
          hasDefault: true,
          default: "medium",
        },
      },
    } as any;

    const model = fromDrizzle({ tasks: drizzleTasks }).configure({
      entities: {
        tasks: {
          publish: {
            read: ["id", "title", "points", "urgent", "priority"],
            create: ["title", "points", "urgent", "priority"],
            patch: ["title", "points", "urgent", "priority"],
          },
          fields: {
            title: { label: "Title", minLength: 2 },
            points: { label: "Points", control: "number", min: 1, max: 100 },
            urgent: { label: "Urgent", control: "checkbox" },
            priority: { label: "Priority", control: "select" },
          },
        },
      },
    });

    const taskFormDef = model.form("tasks", {
      name: "task",
      mode: "create",
      fields: { title: true, points: true, urgent: true, priority: true },
    });

    let resolveSubmit!: (v: unknown) => void;
    let rejectSubmit!: (e: unknown) => void;
    let submitCalls = 0;

    let form!: ReturnType<typeof createSolidForm<typeof taskFormDef>>;
    const dispose = createRoot((d) => {
      form = createSolidForm(taskFormDef, {
        submit: () =>
          new Promise((res, rej) => {
            submitCalls++;
            resolveSubmit = res;
            rejectSubmit = rej;
          }),
      });
      return d;
    });

    // Verify .props() shapes for text, number, checkbox, select
    expect(form.fields.title.props().type).toBe("text");
    expect(form.fields.points.props().type).toBe("number");
    expect(form.fields.urgent.props().type).toBe("checkbox");
    expect(form.fields.urgent.props().checked).toBe(false);
    expect(form.fields.priority.props().type).toBeUndefined();
    expect(form.fields.priority.props().value).toBe("medium");
    expect(form.dirty()).toBe(false);

    // Exercise native input events
    form.fields.title.props().onInput?.({ currentTarget: { value: "Ship tests" } } as unknown as Event);
    form.fields.points.props().onInput?.({ currentTarget: { value: "8" } } as unknown as Event);
    form.fields.urgent.props().onChange?.({ currentTarget: { checked: true } } as unknown as Event);
    form.fields.priority.props().onChange?.({ currentTarget: { value: "high" } } as unknown as Event);
    form.fields.title.props().onBlur?.();
    flush();

    expect(form.dirty()).toBe(true);
    expect(form.fields.title.touched()).toBe(true);
    expect(form.fields.points.value()).toBe(8);
    expect(form.fields.urgent.value()).toBe(true);
    expect(form.fields.urgent.props().checked).toBe(true);
    expect(form.fields.priority.value()).toBe("high");

    // Nullable number clearing to null & non-numeric string safety (no "NaN" displayed)
    form.fields.points.props().onInput?.({ currentTarget: { value: "" } } as unknown as Event);
    flush();
    expect(form.fields.points.value()).toBeNull();
    form.fields.points.props().onInput?.({ currentTarget: { value: "not-num" } } as unknown as Event);
    flush();
    expect(form.fields.points.props().value).toBe("not-num");
    form.fields.points.props().onInput?.({ currentTarget: { value: "13" } } as unknown as Event);
    flush();
    expect(form.fields.points.value()).toBe(13);

    // Async pending state disables all inputs and deduplicates concurrent submit()
    const p1 = form.submit();
    flush();
    expect(form.submitting()).toBe(true);
    expect(form.pending()).toBe(true);
    expect(form.fields.title.props().disabled).toBe(true);

    const p2 = await form.submit();
    expect(p2).toMatchObject({ ok: false, skipped: true, reason: "pending" });
    expect(submitCalls).toBe(1);

    // Server validation rejection maps field error + preserves draft
    rejectSubmit(
      new IvmValidationError({
        message: "Duplicate task title",
        issues: [{ path: "title", message: "Title already exists" }],
      }),
    );
    const res1 = await p1;
    flush();

    expect(res1.ok).toBe(false);
    expect(form.submitting()).toBe(false);
    expect(form.error()).toBe("Duplicate task title");
    expect(form.fields.title.error()).toBe("Title already exists");
    expect(form.fields.title.value()).toBe("Ship tests");
    expect(form.fields.urgent.value()).toBe(true);

    // reset() clears dirty, touched, errors, and restores baseline values!
    form.reset();
    flush();
    expect(form.dirty()).toBe(false);
    expect(form.error()).toBeUndefined();
    expect(form.fields.title.error()).toBeUndefined();
    expect(form.fields.title.value()).toBe("");
    expect(form.fields.urgent.value()).toBe(false);
    expect(form.fields.priority.value()).toBe("medium");

    // Successful submit resolves cleanly
    form.fields.title.set("Fresh Task");
    const p3 = form.submit();
    resolveSubmit({ id: "t1" });
    const res3 = await p3;
    flush();
    expect(res3.ok).toBe(true);
    expect(form.dirty()).toBe(false);

    dispose();
  });

  it("bridge.route({ contract, component }) wires query codecs, custom preload, children, missing/invalid params, SSR dehydration, and hash sync", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const routeTable = localSingleton("route", { projectId: "p1", status: "all" as "all" | "backlog" | "done", page: 1 });

    const boardView = defineView({
      name: "contractBridgeIssues",
      tables: { issues, route: routeTable },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            key: i.key,
            title: i.title,
            status: i.status,
            priority: i.priority,
            done: i.done,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const boardContract = route("/projects/:projectId/issues")
      .id("project-issues")
      .query({
        page: urlParam.number(1),
        status: urlParam.enum(["all", "backlog", "done"] as const, "all"),
      })
      .views({ issues: boardView });

    const harness = createMemoryHarness({
      views: [boardView],
      tables: [issues],
      localTables: [routeTable],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", key: "C-1", title: "Core 1", status: "backlog", priority: "high", done: false },
          { id: "i2", projectId: "p2", key: "S-1", title: "Sync 1", status: "done", priority: "low", done: true },
        ],
      },
    });

    // 1. SSR-safe bridge with `client = undefined` must construct & dehydrate without throwing!
    let liveClient: typeof harness.client | undefined = undefined;
    let customPreloadCalls = 0;
    const ChildPage = () => null;
    const BoardPage = () => null;

    const bridge = createSolidRouterBridge(() => liveClient, {
      routeTable,
      parkMs: 0,
    });

    const routeCfg = bridge.route({
      contract: boardContract,
      component: BoardPage,
      preload: () => {
        customPreloadCalls++;
      },
      children: [{ path: "/:issueId", component: ChildPage }],
    });

    expect(routeCfg.path).toBe("/projects/:projectId/issues");
    expect(routeCfg.component).toBe(BoardPage);
    expect(routeCfg.children?.length).toBe(1);
    expect(routeCfg.info.uivmContract).toBe(boardContract);
    expect(routeCfg.info.uivmQuery).toBeDefined();

    // decodeContractQuery handles valid, missing, and invalid query values cleanly
    const codecs = routeCfg.info.uivmQuery as any;
    expect(decodeContractQuery(codecs, "?page=4&status=done")).toEqual({ page: 4, status: "done" });
    expect(decodeContractQuery(codecs, "?page=notanumber&status=bogus")).toEqual({ page: 1, status: "all" });
    expect(decodeContractQuery(codecs, "")).toEqual({ page: 1, status: "all" });

    // Preload on SSR (client === undefined) is a safe no-op for UIVM while still running user preload
    expect(() =>
      routeCfg.preload?.({
        params: { projectId: undefined },
        location: { pathname: "/projects//issues", search: "?page=abc" },
        intent: "preload",
      }),
    ).not.toThrow();
    expect(customPreloadCalls).toBe(1);

    // SSR dehydration from contract route + client hydration
    const snap = await bridge.dehydrate(
      harness.server,
      [{ params: { projectId: "p2" }, route: routeCfg }],
      "/projects/p2/issues?page=2&status=done",
    );
    expect(snap.tables.issues?.map((r) => r.id)).toEqual(["i2"]);

    // Hydrate client and run preload with live client (missing param is also safe!)
    liveClient = harness.client;
    hydrateClient(harness.client, snap);

    expect(() =>
      routeCfg.preload?.({
        params: {},
        location: { pathname: "/projects/issues", search: "" },
        intent: "preload",
      }),
    ).not.toThrow();

    routeCfg.preload?.({
      params: { projectId: "p2" },
      location: { pathname: "/projects/p2/issues", search: "?page=2&status=done" },
      intent: "preload",
    });
    await harness.flush();
    expect(customPreloadCalls).toBe(3);

    // syncSolidRouterState responds to hash-only changes when toRouteState reads hash
    const hashTable = localSingleton("hashRoute", { tab: "" });
    const hashHarness = createMemoryHarness({
      views: [],
      tables: [],
      localTables: [hashTable],
    });
    const [hashSig, setHashSig] = createSignal("#overview");
    const disposeSync = createRoot((d) => {
      syncSolidRouterState(
        hashHarness.client,
        {
          location: {
            pathname: "/projects/p2",
            search: "",
            get hash() {
              return hashSig();
            },
          },
          params: { projectId: "p2" },
        },
        {
          routeTable: hashTable,
          toRouteState: ({ location }) => ({ tab: location.hash ?? "" }),
        },
      );
      return d;
    });

    expect(hashHarness.client.singleton(hashTable).get().tab).toBe("#overview");
    setHashSig("#activity");
    flush();
    expect(hashHarness.client.singleton(hashTable).get().tab).toBe("#activity");

    disposeSync();
    await hashHarness.dispose();
    await harness.dispose();
  });

  it("@doeixd/uivm/solid maintains zero runtime imports of @tanstack/db or @doeixd/uivm-planner", () => {
    const solidSrc = readFileSync(
      resolve(process.cwd(), "packages/dom/src/solid.ts"),
      "utf8",
    );
    const importLines = solidSrc
      .split("\n")
      .filter((line) => /^\s*import\b/.test(line) || /\bfrom\s+["']/.test(line));
    const joined = importLines.join("\n");
    expect(joined).not.toContain("@tanstack/db");
    expect(joined).not.toContain("@doeixd/uivm-planner");
    expect(joined).not.toContain("@solidjs/router");
  });
});
