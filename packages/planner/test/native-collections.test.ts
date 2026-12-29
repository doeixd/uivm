import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  BasicIndex,
  DbClient,
  collectionOptions,
  createCollection,
  eq,
  localOnlyCollectionOptions,
  localStorageCollectionOptions,
  type Collection,
} from "@tanstack/db";
import {
  createDb,
  createMemoryHarness,
  defineDerivedValue,
  defineDerivedView,
  defineSurface,
  defineView,
  fromCollection,
  localSingleton,
  table,
} from "../src/index.js";

describe("First-class TanStack DB collections (Issue #1 — planner, DbClient, overrides, SSR, lifecycle)", () => {
  it("resolves collectionOptions via DbClient with exact identity, preserves native writes/keys/utils, and joins with server tables", async () => {
    interface Issue {
      id: string;
      title: string;
      status: string;
    }
    interface Pin {
      issueId: string;
      position: number;
    }

    const issues = table<Issue>("issues", { key: "id" });
    const pins = collectionOptions("pulse:pins", () =>
      localOnlyCollectionOptions<Pin>({
        id: "pulse:pins",
        getKey: (p) => p.issueId,
      }),
    );
    const filters = localSingleton("filters", { status: "all" });

    // Static planning must NOT invoke collectionOptions factory or open storage!
    let factoryCalls = 0;
    const trackedLs = collectionOptions("pulse:prefs", () => {
      factoryCalls++;
      return localStorageCollectionOptions<{ id: string; compact: boolean }>({
        id: "pulse:prefs",
        storageKey: "test:pulse:prefs",
        getKey: (r) => r.id,
      });
    });

    const db = createDb({ issues, pins, prefs: trackedLs, filters });
    const pinnedIssues = defineView({
      name: "pinnedIssues",
      tables: { issues, pins },
      query: (q, t) =>
        q
          .from({ issue: t.issues })
          .innerJoin({ pin: t.pins }, ({ issue, pin }) => eq(issue.id, pin.issueId))
          .select(({ issue, pin }) => ({
            id: issue.id,
            title: issue.title,
            position: pin.position,
          }))
          .orderBy(({ pin }) => pin.position),
    });

    expect(factoryCalls).toBe(0);

    const injectedDbClient = new DbClient();
    const harness = createMemoryHarness({
      tables: db,
      views: [pinnedIssues],
      initialData: {
        issues: [
          { id: "i-1", title: "Ship native collections", status: "in_progress" },
          { id: "i-2", title: "Keep exact identity", status: "backlog" },
        ],
      },
    });
    const client = db.createClient({
      transport: harness.transport.client,
      views: [pinnedIssues],
      dbClient: injectedDbClient,
      persist: false,
    });

    // Exact identity with injected DbClient & adapter .utils preserved
    expect(client.db.pins).toBe(injectedDbClient.collection(pins));
    expect(typeof client.db.prefs.utils.clearStorage).toBe("function");
    expectTypeOf(client.db.prefs.utils.clearStorage).toBeFunction();
    // 1 materialization for harness.client + 1 isolated materialization for `client`
    expect(factoryCalls).toBe(2);

    // Mount joined view + surface + derived value sharing the exact same collection
    let viewUpdates = 0;
    const mounted = client.mount(pinnedIssues);
    mounted.rows.subscribe(() => {
      viewUpdates++;
    });
    const pinCountVal = defineDerivedValue({
      name: "pinCount",
      from: { pins },
      compute: ({ pins: list }) => list.length,
    });
    const mountedCount = client.mount(pinCountVal);

    const surface = defineSurface(
      { views: { pinned: pinnedIssues }, collections: { pins }, state: { filters } },
      (req) => req,
    );
    const resolvedSurface = surface.resolve(client);
    expect(resolvedSurface.req.collections.pins).toBe(client.db.pins);
    expect(resolvedSurface.req.collections.pins).toBe(injectedDbClient.collection(pins));

    await harness.flush();
    expect(mounted.values()).toEqual([]);
    expect(mountedCount()).toBe(0);

    // Native insert updates joined view, derived value, and inspector with 0 extra server subscribes
    const subscribesBefore = harness.server.stats().subscribeCount;
    viewUpdates = 0;
    client.db.pins.insert({ issueId: "i-2", position: 1 });
    await harness.flush();

    expect(harness.server.stats().subscribeCount).toBe(subscribesBefore);
    expect(mounted.values()).toEqual([{ id: "i-2", title: "Keep exact identity", position: 1 }]);
    expect(mountedCount()).toBe(1);
    expect(viewUpdates).toBeGreaterThanOrEqual(1);

    // Inspection metadata includes sourceId, ownership, readiness, execution & lazy sampleRows
    const snap = client.inspect();
    const pinsDetail = snap.localTableDetails.find((t) => t.name === "pulse:pins");
    expect(pinsDetail).toMatchObject({
      sourceId: "pulse:pins",
      ownership: "injected-dbclient",
      readiness: "ready",
      execution: "client",
      rows: 1,
    });
    expect(pinsDetail?.sampleRows).toEqual([{ issueId: "i-2", position: 1 }]);

    // Disposing UIVM detaches observers ONLY — injected DbClient remains usable!
    resolvedSurface.dispose();
    mountedCount.dispose();
    mounted.dispose();
    await client.disposeAsync();

    const afterDispose = injectedDbClient.collection(pins);
    expect(afterDispose.size).toBe(1);
    afterDispose.insert({ issueId: "i-1", position: 2 });
    expect(afterDispose.size).toBe(2);

    await injectedDbClient.cleanup();
    await harness.dispose();
  });

  it("isolates two concurrent SSR requests sharing one module-scoped collectionOptions descriptor", async () => {
    interface Item {
      id: string;
      tag: string;
    }
    const items = table<Item>("items", { key: "id" });
    const reqFilter = collectionOptions("ssr:filter", () =>
      localOnlyCollectionOptions<{ id: string; tag: string }>({
        id: "ssr:filter",
        getKey: (r) => r.id,
      }),
    );
    const filteredView = defineView({
      name: "ssrFiltered",
      tables: { items, reqFilter },
      query: (q, t) =>
        q
          .from({ item: t.items })
          .innerJoin({ f: t.reqFilter }, ({ item, f }) => eq(item.tag, f.tag))
          .select(({ item }) => ({ id: item.id, tag: item.tag })),
    });
    const db = createDb({ items, reqFilter });

    const noopTransport = {
      send() {},
      onMessage: () => () => {},
      status: "open" as const,
    };

    const clientA = db.createClient({ transport: noopTransport, views: [filteredView], persist: false });
    const clientB = db.createClient({ transport: noopTransport, views: [filteredView], persist: false });

    expect(clientA.db.reqFilter).not.toBe(clientB.db.reqFilter);
    clientA.db.reqFilter.insert({ id: "active", tag: "alpha" });
    clientB.db.reqFilter.insert({ id: "active", tag: "beta" });

    expect(clientA.db.reqFilter.get("active")?.tag).toBe("alpha");
    expect(clientB.db.reqFilter.get("active")?.tag).toBe("beta");
    expect(clientA.inspect().localTableDetails.find((t) => t.name === "ssr:filter")?.ownership).toBe("owned-dbclient");

    // Repeated disposeAsync awaits owned DbClient.cleanup() exactly once
    const cleanupSpy = vi.spyOn(clientA.dbClient, "cleanup");
    await Promise.all([clientA.disposeAsync(), clientA.disposeAsync()]);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    await clientB.disposeAsync();
  });

  it("applies per-client collections overrides to every consumer without mutating the supplied DbClient", async () => {
    interface Issue {
      id: string;
      title: string;
    }
    interface Pin {
      issueId: string;
      position: number;
    }
    const issues = table<Issue>("issues", { key: "id" });
    const pins = collectionOptions("override:pins", () =>
      localOnlyCollectionOptions<Pin>({ id: "override:pins", getKey: (p) => p.issueId }),
    );
    const db = createDb({ issues, pins });
    const joined = defineView({
      name: "joinedOverride",
      tables: { issues, pins },
      query: (q, t) =>
        q
          .from({ issue: t.issues })
          .innerJoin({ pin: t.pins }, ({ issue, pin }) => eq(issue.id, pin.issueId))
          .select(({ issue, pin }) => ({ id: issue.id, title: issue.title, pos: pin.position })),
    });
    const derived = defineDerivedView({
      name: "derivedOverride",
      from: joined,
      with: { pins },
      map: (row, { pins: allPins }) => ({ ...row, totalPins: allPins.length }),
    });

    const overridePins = createCollection(
      localOnlyCollectionOptions<Pin>({
        id: "override:pins:mock",
        getKey: (p) => p.issueId,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
        initialData: [{ issueId: "i-1", position: 10 }],
      }),
    );

    const injectedDbClient = new DbClient();
    const harness = createMemoryHarness({
      tables: db,
      views: [joined],
      initialData: { issues: [{ id: "i-1", title: "Hello" }] },
    });
    const client = db.createClient({
      transport: harness.transport.client,
      views: [joined],
      dbClient: injectedDbClient,
      collections: { pins: overridePins },
      persist: false,
    });

    expect(client.db.pins).toBe(overridePins);
    // Supplied DbClient registry was NOT mutated!
    expect(injectedDbClient.collection(pins)).not.toBe(overridePins);
    expect(injectedDbClient.collection(pins).size).toBe(0);

    const m = client.mount(derived);
    await harness.flush();
    expect(m.values()).toEqual([{ id: "i-1", title: "Hello", pos: 10, totalPins: 1 }]);

    // Borrowed override is NOT wiped by resetSession or destroyed by dispose
    client.resetSession({ clearLocal: true });
    expect(overridePins.size).toBe(1);
    m.dispose();
    await client.disposeAsync();
    expect(overridePins.size).toBe(1);

    await injectedDbClient.cleanup();
    await harness.dispose();
  });

  it("preserves numeric keys without colliding with string keys and supports localStorage cross-tab storage events", async () => {
    const numericColl = createCollection(
      localOnlyCollectionOptions<{ id: number; label: string }>({
        id: "num:items",
        getKey: (r) => r.id,
        initialData: [
          { id: 1, label: "One" },
          { id: 2, label: "Two" },
        ],
      }),
    );
    const db = createDb({ nums: numericColl });
    const noopTransport = { send() {}, onMessage: () => () => {}, status: "open" as const };
    const client = db.createClient({ transport: noopTransport, views: [], persist: false });

    // Exact numeric key type preserved
    expectTypeOf(client.db.nums.get(1)).toEqualTypeOf<{ id: number; label: string } | undefined>();
    expect(client.db.nums.get(1)?.label).toBe("One");

    // localStorageCollectionOptions with shared backing storage & real storage-event fanout across 2 tabs!
    const store = new Map<string, string>();
    const listeners = new Set<(e: StorageEvent) => void>();
    const storageApi = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        const oldValue = store.get(k) ?? null;
        store.set(k, v);
        // Simulate browser delivering storage event to other tabs
        for (const l of listeners) {
          l({ key: k, newValue: v, oldValue, storageArea: storageApi } as unknown as StorageEvent);
        }
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    const storageEventApi = {
      addEventListener: (_type: "storage", l: (e: StorageEvent) => void) => listeners.add(l),
      removeEventListener: (_type: "storage", l: (e: StorageEvent) => void) => listeners.delete(l),
    };

    const tabPrefs = collectionOptions("shared:prefs", () =>
      localStorageCollectionOptions<{ id: string; mode: string }>({
        id: "shared:prefs",
        storageKey: "uivm:test:shared-prefs",
        storage: storageApi,
        storageEventApi,
        getKey: (r) => r.id,
      }),
    );
    const tabDb = createDb({ prefs: tabPrefs });
    const tab1 = tabDb.createClient({ transport: noopTransport, views: [], persist: false });
    const tab2 = tabDb.createClient({ transport: noopTransport, views: [], persist: false });

    tab1.db.prefs.insert({ id: "theme", mode: "light" });
    expect(tab2.db.prefs.get("theme")?.mode).toBe("light");

    await tab1.disposeAsync();
    await tab2.disposeAsync();
    await client.disposeAsync();
  });

  it("rejects duplicate IDs, conflicting overrides, unsupported borrowed policies, view writes, and mixed tx.batch before any write", async () => {
    const a = collectionOptions("dup:id", () =>
      localOnlyCollectionOptions<{ id: string }>({ id: "dup:id", getKey: (r) => r.id }),
    );
    const b = collectionOptions("dup:id", () =>
      localOnlyCollectionOptions<{ id: string }>({ id: "dup:id", getKey: (r) => r.id }),
    );
    expect(() => createDb({ a, b })).toThrow(/duplicate source ID "dup:id"/i);

    // Same source under two aliases is allowed!
    const aliased = createDb({ first: a, second: a });
    const noopTransport = { send() {}, onMessage: () => () => {}, status: "open" as const };
    const aliasedClient = aliased.createClient({ transport: noopTransport, views: [], persist: false });
    expect(aliasedClient.db.first).toBe(aliasedClient.db.second);
    await aliasedClient.disposeAsync();

    // Unsupported maxRows / ttlMs on borrowed collection rejected immediately
    const borrowed = createCollection(
      localOnlyCollectionOptions<{ id: string }>({ id: "ext:remote", getKey: (r) => r.id }),
    );
    expect(() => fromCollection("ext", borrowed, { maxRows: 5 })).toThrow(/maxRows and ttlMs/i);
    expect(() => fromCollection("ext", borrowed, { ttlMs: 1000 })).toThrow(/maxRows and ttlMs/i);

    // Invalid non-collection override rejected
    const todos = table<{ id: string; title: string }>("todos", { key: "id" });
    const db = createDb({ todos, a });
    expect(() =>
      db.createClient({
        transport: noopTransport,
        views: [],
        collections: { a: { notACollection: true } as any },
      }),
    ).toThrow(/must be a live TanStack DB Collection/i);

    // Mixed atomic batch & writes to views / native collections rejected BEFORE any write
    const todosView = defineView({
      name: "todosView",
      tables: { todos },
      query: (q, t) => q.from({ todos: t.todos }).select(({ todos: r }) => ({ id: r.id, title: r.title })),
    });
    const harness = createMemoryHarness({
      tables: db,
      views: [todosView],
      initialData: { todos: [{ id: "t1", title: "Original" }] },
    });
    const client = db.createClient({
      transport: harness.transport.client,
      views: [todosView],
      persist: false,
    });

    expect(() => client.tx.insert(a as any, { id: "x" })).toThrow(/native write\/transaction API/i);
    expect(() => client.tx.upsert(a as any, { id: "x" })).toThrow(/native write\/transaction API/i);
    expect(() => client.tx.insert(todosView as any, { id: "x" })).toThrow(/read-only/i);
    expect(() => client.resolveCollection(todos as any)).toThrow(/cannot resolve a server table/i);
    expect(() =>
      client.tx.batch((bTx) => {
        bTx.patch(todos, "t1", { title: "ShouldNotRun" });
        bTx.insert(a as any, { id: "x" });
      }),
    ).toThrow(/native write\/transaction API/i);

    await harness.flush();
    // Verify the first op in the rejected mixed batch did NOT execute!
    expect(harness.server.inspect().tables.todos).toBe(1);
    const m = client.mount(todosView);
    await harness.flush();
    expect(m.first()?.title).toBe("Original");

    m.dispose();
    await client.disposeAsync();
    await harness.dispose();
  });

  it("handles dynamic view mount via DbClient and alias-order-independent collection overrides", async () => {
    const items = table<{ id: string; title: string }>("items", { key: "id" });
    const pins = collectionOptions("dyn:pins", () =>
      localOnlyCollectionOptions<{ issueId: string }>({
        id: "dyn:pins",
        getKey: (p) => p.issueId,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
      }),
    );

    const viewAliasFirst = defineView({
      name: "aliasFirst",
      tables: { items, p: pins },
      query: (q, t) =>
        q
          .from({ i: t.items })
          .innerJoin({ p: t.p }, ({ i, p }) => eq(i.id, p.issueId))
          .select(({ i }) => ({ id: i.id, title: i.title })),
    });
    const viewCanonicalSecond = defineView({
      name: "canonicalSecond",
      tables: { items, pins },
      query: (q, t) =>
        q
          .from({ i: t.items })
          .innerJoin({ p: t.pins }, ({ i, p }) => eq(i.id, p.issueId))
          .select(({ i }) => ({ id: i.id, title: i.title })),
    });

    const overridePins = createCollection(
      localOnlyCollectionOptions<{ issueId: string }>({
        id: "dyn:pins:override",
        getKey: (p) => p.issueId,
        autoIndex: "eager",
        defaultIndexType: BasicIndex,
        initialData: [{ issueId: "i-1" }],
      }),
    );

    const harness = createMemoryHarness({
      tables: [items],
      views: [viewAliasFirst, viewCanonicalSecond],
      initialData: { items: [{ id: "i-1", title: "Matched" }] },
    });

    // Standalone createClient where alias "p" appears BEFORE alias "pins", overridden by "pins"
    const client = createDb({ items }).createClient({
      transport: harness.transport.client,
      views: [viewAliasFirst, viewCanonicalSecond],
      collections: { pins: overridePins },
      persist: false,
    });

    const m1 = client.mount(viewAliasFirst);
    await harness.flush();
    expect(m1.values()).toEqual([{ id: "i-1", title: "Matched" }]);
    expect(client.resolveCollection(pins)).toBe(overridePins);

    // Dynamic mount of an unregistered view still materializes through injected DbClient
    const dynView = defineView({
      name: "unregisteredDyn",
      tables: { items, pins },
      query: (q, t) =>
        q
          .from({ i: t.items })
          .innerJoin({ p: t.pins }, ({ i, p }) => eq(i.id, p.issueId))
          .select(({ i }) => ({ id: i.id, title: i.title })),
    });
    const injectedDb = new DbClient();
    const dynClient = createDb({ items }).createClient({
      transport: harness.transport.client,
      views: [],
      dbClient: injectedDb,
      persist: false,
    });
    const mDyn = dynClient.mount(dynView);
    expect(dynClient.resolveCollection(pins)).toBe(injectedDb.collection(pins));

    mDyn.dispose();
    await dynClient.disposeAsync();
    await injectedDb.cleanup();
    m1.dispose();
    await client.disposeAsync();
    await harness.dispose();
  });
});
