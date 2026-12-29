import { createEffect, createRoot, createSignal, flush } from "solid-js";
import { describe, expect, it } from "vitest";
import {
  BasicIndex,
  DbClient,
  collectionOptions,
  createClient,
  createCollection,
  createInMemoryTransport,
  createServer,
  defineDb,
  defineSurface,
  defineView,
  eq,
  expireAfter,
  gt,
  local,
  localOnlyCollectionOptions,
  localSingleton,
  mergeRequirements,
  param,
  persistent,
  retainLast,
  server,
  singleton,
  table,
  view,
} from "../src/index.js";
import { createTestApp } from "../src/testing.js";
import { setReactiveBridge } from "@doeixd/uivm-core";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// Register SolidJS reactive bridge so observeReactive works in planner-only tests
setReactiveBridge({
  readValue(source) {
    return source.get();
  },
  trackStream() {},
  observe(fn) {
    let disposeRoot: (() => void) | undefined;
    createRoot((dispose) => {
      disposeRoot = dispose;
      createEffect(
        () => {
          fn();
        },
        () => {},
      );
    });
    return () => disposeRoot?.();
  },
});

describe("Follow-up 1: widened surface state, injected DbClient overrides, and composable views", () => {
  it("binds native CollectionOptions, localTable, and localSingleton under defineSurface({ state }) with exact client.db identity", () => {
    interface Pin {
      issueId: string;
      position: number;
    }
    interface FilterState {
      status: string;
      search: string;
    }
    interface Toast {
      id: string;
      msg: string;
    }

    const pins = collectionOptions("fu1:pins", () =>
      localOnlyCollectionOptions<Pin>({
        id: "fu1:pins",
        getKey: (p) => p.issueId,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );
    const db = defineDb({
      pins,
      filters: singleton<FilterState>({ status: "all", search: "" }),
      toasts: local<Toast>({ key: "id" }),
    });

    const mem = createInMemoryTransport();
    createServer({ transport: mem.server, tables: [], views: [] });
    const client = db.createClient({ transport: mem.client, persist: false });

    const SurfaceA = defineSurface(
      {
        state: { pins, filters: db.filters, toasts: db.toasts },
      },
      (req) => req,
    );
    const SurfaceB = defineSurface({ state: { pins } }, (req) => req);
    const merged = mergeRequirements(SurfaceA.requires, SurfaceB.requires);
    expect(Object.keys(merged.state ?? {}).sort()).toEqual(["filters", "pins", "toasts"]);

    const handle = SurfaceA.resolve(client);
    // Exact identity with client.db!
    expect(handle.req.state.pins).toBe(client.db.pins);
    expect(handle.req.state.filters).toBe(client.db.filters);

    handle.req.state.pins.insert({ issueId: "i-1", position: 1 });
    expect(client.db.pins.get("i-1")?.position).toBe(1);

    handle.req.state.toasts.insert({ id: "t-1", msg: "hello" });
    expect(client.db.toasts.stream!.value("t-1")?.msg).toBe("hello");

    handle.dispose();
    client.dispose();
  });

  it("rejects conflicting collection overrides when injected DbClient has already materialized that descriptor", () => {
    const pins = collectionOptions("fu1:conflict-pins", () =>
      localOnlyCollectionOptions<{ id: string }>({
        id: "fu1:conflict-pins",
        getKey: (r) => r.id,
      }),
    );
    const db = defineDb({ pins });
    const dbClient = new DbClient();
    // Pre-materialize `pins` on the shared DbClient
    const existing = dbClient.collection(pins);
    expect(existing.id).toBe("fu1:conflict-pins");

    // Passing a *different* collection override for the already-materialized descriptor must fail
    const replacement = createCollection(
      localOnlyCollectionOptions<{ id: string }>({
        id: "fu1:conflict-pins-alt",
        getKey: (r) => r.id,
      }),
    );

    const mem = createInMemoryTransport();
    createServer({ transport: mem.server, tables: [], views: [] });
    expect(() =>
      db.createClient({
        transport: mem.client,
        dbClient,
        collections: { pins: replacement },
        persist: false,
      }),
    ).toThrow(/already materialized/i);

    // Passing the *same* already-materialized instance is allowed
    const mem2 = createInMemoryTransport();
    createServer({ transport: mem2.server, tables: [], views: [] });
    const okClient = db.createClient({
      transport: mem2.client,
      dbClient,
      collections: { pins: existing },
      persist: false,
    });
    expect(okClient.db.pins).toBe(existing);
    okClient.dispose();
    void dbClient.cleanup();
  });

  it("supports composable read-only view inputs reusing parent cut (101-issue fixture: 0 rows when only #101 pinned, 0 extra subscribes)", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
    }
    interface Pin {
      issueId: string;
      position: number;
    }

    const issues = table<Issue>("issues");
    const pins = collectionOptions("fu1:101-pins", () =>
      localOnlyCollectionOptions<Pin>({
        id: "fu1:101-pins",
        getKey: (p) => p.issueId,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );

    const topIssues = view("topIssues", {
      from: { issues },
      params: { projectId: param.string("p-1") },
      query: (q, t, p) =>
        q
          .from({ i: t.issues })
          .where(({ i }) => eq(i.projectId, p.projectId))
          .select(({ i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ i }) => i.id)
          .limit(100),
    });

    // Composable read-only view input: joins the already-mounted `topIssues` view with local `pins`!
    const visiblePins = defineView({
      name: "visiblePins",
      tables: { visible: topIssues, pins },
      query: (q, t) =>
        q
          .from({ v: t.visible })
          .innerJoin({ pin: t.pins }, ({ v, pin }) => eq(v.id, pin.issueId))
          .select(({ v, pin }) => ({
            id: v.id,
            title: v.title,
            position: pin.position,
          }))
          .orderBy(({ pin }) => pin.position),
    });

    const seeded: Issue[] = [];
    for (let i = 1; i <= 101; i++) {
      seeded.push({
        id: `i-${String(i).padStart(3, "0")}`,
        projectId: "p-1",
        title: `Issue #${i}`,
      });
    }

    const db = defineDb({ issues, pins });
    const mem = createInMemoryTransport();
    const srv = createServer({
      transport: mem.server,
      tables: [issues],
      views: [topIssues, visiblePins],
      initialData: { issues: seeded },
    });
    const client = db.createClient({
      transport: mem.client,
      views: [topIssues, visiblePins],
      persist: false,
    });

    // Mount parent first
    const parentMount = client.mount(topIssues);
    await wait(50);
    expect(parentMount.rows.keys().length).toBe(100);
    const subsAfterParent = srv.stats().subscribeCount;

    // Pin ONLY issue #101 (outside the 100-row cut!)
    client.db.pins.insert({ issueId: "i-101", position: 1 });

    // Mount composable child view -> must reuse parent cut (0 extra server subscribes) and emit 0 rows!
    const childMount = client.mount(visiblePins);
    await wait(50);
    expect(srv.stats().subscribeCount).toBe(subsAfterParent);
    expect(childMount.rows.values()).toEqual([]);

    // Pinning an issue inside the top 100 appears immediately with 0 extra server subscribes
    client.db.pins.insert({ issueId: "i-005", position: 2 });
    await wait(30);
    expect(srv.stats().subscribeCount).toBe(subsAfterParent);
    expect(childMount.rows.values()).toEqual([{ id: "i-005", title: "Issue #5", position: 2 }]);

    // Unpinning removes it cleanly
    client.db.pins.delete("i-005");
    await wait(30);
    expect(childMount.rows.values()).toEqual([]);

    childMount.dispose();
    parentMount.dispose();
    client.dispose();
  });
});

describe("Follow-up 2: declarative defineDb, policies, unified view(), bound refinements, and reactive params", () => {
  it("resolves anonymous declaration names from object keys, supports explicit overrides, enforces policies, and respects device vs session scopes", async () => {
    interface Item {
      id: string;
      label: string;
    }
    const db = defineDb({
      issues: server<Item>(),
      renamed: server<Item>({ name: "custom_items" }),
      toasts: local<Item>({ key: "id", policies: [retainLast(3), expireAfter(60)] }),
      filters: singleton({ status: "all", search: "" }),
      theme: persistent({ mode: "dark" as "dark" | "light" }, { key: "fu2:theme", scope: "device" }),
      sessionPrefs: persistent({ compact: false }, { key: "fu2:prefs", scope: "session" }),
    });

    expect(db.issues.__ivmTable.name).toBe("issues");
    expect(db.renamed.__ivmTable.name).toBe("custom_items");
    expect(db.toasts.__ivmTable.name).toBe("toasts");
    expect(db.filters.__ivmTable.name).toBe("filters");
    expect(db.theme.__ivmTable.name).toBe("theme");
    expect(db.theme.__ivmTable.persistScope).toBe("device");
    expect(db.sessionPrefs.__ivmTable.persistScope).toBe("session");

    // Duplicate / invalid policy diagnostics
    expect(() => retainLast(0)).toThrow(/finite number >= 1/i);
    expect(() =>
      defineDb({ bad: local<Item>({ policies: [retainLast(2), retainLast(4)] }) }),
    ).toThrow(/retainLast.*more than once/i);
    expect(() =>
      defineDb({ bad: local<Item>({ policies: [expireAfter(100), expireAfter(200)] }) }),
    ).toThrow(/expireAfter.*more than once/i);
    expect(() => persistent({ x: 1 }, { key: "", scope: "device" })).toThrow(/non-empty storage `key`/i);

    const mem = createInMemoryTransport();
    createServer({ transport: mem.server, tables: [db.issues], views: [] });
    const client = db.createClient({ transport: mem.client, persist: false });

    // retainLast(3) bounds local table to last 3 rows
    for (let i = 1; i <= 5; i++) {
      client.db.toasts.insert({ id: `t-${i}`, label: `Toast ${i}` });
    }
    const toastColl = client.localTable(db.toasts)!;
    expect(toastColl.size).toBe(3);
    expect(toastColl.has("t-1")).toBe(false);
    expect(toastColl.has("t-5")).toBe(true);

    // expireAfter(60) evicts automatically
    await wait(95);
    expect(toastColl.size).toBe(0);

    // device scope survives resetSession({ clearLocal: true }), while session scope clears!
    client.db.theme.set({ mode: "light" });
    client.db.sessionPrefs.set({ compact: true });
    client.db.filters.set({ status: "done" });
    client.resetSession({ clearLocal: true });
    expect(client.db.theme.get().mode).toBe("light");
    expect(client.db.sessionPrefs.get().compact).toBe(false);
    expect(client.db.filters.get().status).toBe("all");

    client.dispose();
  });

  it("lowers view(..., { params, query }) equivalently to explicit defineView and rejects unsupported param positions", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
      priority: number;
    }
    const issues = table<Issue>("issues");

    const explicitView = defineView({
      name: "explicitIssues",
      tables: { issues },
      params: { projectId: param.string("p-1") },
      query: (q, t) =>
        q
          .from({ i: t.issues })
          .innerJoin({ $params: t.$params }, ({ i, $params }) => eq(i.projectId, $params.projectId))
          .select(({ i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ i }) => i.id)
          .limit(10),
    });

    const unifiedView = view("unifiedIssues", {
      from: { issues },
      params: { projectId: param.string("p-1") },
      query: (q, t, p) =>
        q
          .from({ i: t.issues })
          .where(({ i }) => eq(i.projectId, p.projectId))
          .select(({ i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ i }) => i.id)
          .limit(10),
    });

    // Exact plan equivalence
    expect(unifiedView.plan.params).toEqual(explicitView.plan.params);
    expect(unifiedView.plan.limit).toBe(explicitView.plan.limit);
    expect(unifiedView.plan.rootTable).toBe(explicitView.plan.rootTable);

    // Reject non-equality param predicate
    expect(() =>
      view("badParamPos", {
        from: { issues },
        params: { minPriority: param.number(1) },
        query: (q, t, p) =>
          q.from({ i: t.issues }).where(({ i }) => gt(i.priority, p.minPriority)),
      }),
    ).toThrow(/equality predicate/i);

    // Reject param ref in select
    expect(() =>
      view("badParamSelect", {
        from: { issues },
        params: { projectId: param.string("p-1") },
        query: (q, t, p) =>
          q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, pid: p.projectId })),
      }),
    ).toThrow(/only supported in \.where/i);

    // Runtime output equivalence
    const seed = {
      issues: [
        { id: "i-1", projectId: "p-1", title: "A", priority: 1 },
        { id: "i-2", projectId: "p-2", title: "B", priority: 2 },
        { id: "i-3", projectId: "p-1", title: "C", priority: 3 },
      ],
    };
    const app = createTestApp({ tables: [issues], views: [explicitView, unifiedView], initialData: seed });
    const m1 = app.client.mount(explicitView);
    const m2 = app.client.mount(unifiedView);
    await wait(40);
    expect(m2.rows.values()).toEqual(m1.rows.values());
    expect(m2.rows.values().map((r) => r.id)).toEqual(["i-1", "i-3"]);

    m1.dispose();
    m2.dispose();
    app.dispose();
  });

  it("supports owner-scoped bound refinement view({ from: mounted, state: { signal, singleton }, filter, map })", async () => {
    interface Issue {
      id: string;
      title: string;
      done: boolean;
    }
    const issues = table<Issue>("issues");
    const filters = localSingleton("fu2_filters", { query: "" });
    const allIssues = view("allIssues", {
      from: { issues },
      query: (q, t) =>
        q
          .from({ i: t.issues })
          .select(({ i }) => ({ id: i.id, title: i.title, done: i.done }))
          .orderBy(({ i }) => i.id),
    });

    const app = createTestApp({
      tables: [issues],
      views: [allIssues],
      initialData: {
        issues: [
          { id: "i-1", title: "Fix sync", done: false },
          { id: "i-2", title: "Write docs", done: true },
          { id: "i-3", title: "Fix tests", done: true },
        ],
      },
    });
    const baseMount = app.client.mount(allIssues);
    await wait(40);

    const [onlyDone, setOnlyDone] = createSignal(false);
    const filtersHandle = app.client.singleton(filters);

    const bound = view({
      from: baseMount,
      state: { onlyDone, filters: filtersHandle },
      filter: (r, { onlyDone: doneOnly, filters: f }) =>
        (!doneOnly || r.done) && r.title.toLowerCase().includes(f.query.toLowerCase()),
      map: (r) => ({ id: r.id, label: r.title.toUpperCase() }),
    });

    expect(bound.rows.values().map((r) => r.id)).toEqual(["i-1", "i-2", "i-3"]);

    // Updating plain Solid signal pushes live updates!
    let deltaCount = 0;
    const unsub = bound.rows.subscribe(() => deltaCount++);
    flush();
    setOnlyDone(true);
    flush();
    expect(bound.rows.values().map((r) => r.id)).toEqual(["i-2", "i-3"]);
    expect(deltaCount).toBeGreaterThan(0);

    // Updating UIVM singleton also updates reactively!
    filtersHandle.set({ query: "fix" });
    expect(bound.rows.values()).toEqual([{ id: "i-3", label: "FIX TESTS" }]);

    unsub();
    bound.dispose();
    baseMount.dispose();
    app.dispose();
  });

  it("isolates reactive params per client.mount(view, { params }) and discards out-of-order responses", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
    }
    const issues = table<Issue>("issues");
    const projectIssues = view("isoIssues", {
      from: { issues },
      params: { projectId: param.string("p-1") },
      query: (q, t, p) =>
        q
          .from({ i: t.issues })
          .where(({ i }) => eq(i.projectId, p.projectId))
          .select(({ i }) => ({ id: i.id, projectId: i.projectId, title: i.title }))
          .orderBy(({ i }) => i.id),
    });

    const mem = createInMemoryTransport();
    createServer({
      transport: mem.server,
      tables: [issues],
      views: [projectIssues],
      initialData: {
        issues: [
          { id: "i-1", projectId: "p-1", title: "Alpha" },
          { id: "i-2", projectId: "p-2", title: "Beta" },
          { id: "i-3", projectId: "p-3", title: "Gamma" },
        ],
      },
    });
    const client = createClient({
      transport: mem.client,
      views: [projectIssues],
      persist: false,
    });

    const [pidA, setPidA] = createSignal("p-1");
    const mountA = client.mount(projectIssues, { params: { projectId: pidA } });
    const mountB = client.mount(projectIssues, { params: { projectId: "p-2" } });
    await wait(50);

    // Parameter isolation: mountA sees p-1 while mountB independently sees p-2
    expect(mountA.rows.values().map((r) => r.id)).toEqual(["i-1"]);
    expect(mountB.rows.values().map((r) => r.id)).toEqual(["i-2"]);

    // Rapid param switches on mountA (p-1 -> p-2 -> p-3) coalesce/settle to p-3 without clobbering mountB!
    flush();
    setPidA("p-2");
    setPidA("p-3");
    flush();
    await wait(60);
    expect(mountA.rows.values().map((r) => r.id)).toEqual(["i-3"]);
    expect(mountB.rows.values().map((r) => r.id)).toEqual(["i-2"]);

    mountA.dispose();
    mountB.dispose();
    client.dispose();
  });

  it("supports WritableField via singleton.field(key) patching only the targeted key", () => {
    const db = defineDb({
      filters: singleton({ status: "all", search: "", compact: false }),
    });
    const mem = createInMemoryTransport();
    createServer({ transport: mem.server, tables: [], views: [] });
    const client = db.createClient({ transport: mem.client, persist: false });

    const searchField = client.db.filters.field("search");
    const compactField = client.db.filters.field("compact");
    expect(searchField.get()).toBe("");
    searchField.set("sync");
    expect(client.db.filters.get()).toEqual({ status: "all", search: "sync", compact: false });
    compactField.set(true);
    expect(client.db.filters.get()).toEqual({ status: "all", search: "sync", compact: true });

    client.dispose();
  });
});
