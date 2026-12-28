import { describe, expect, it } from "vitest";
import {
  AsyncResult,
  IvmAuthError,
  IvmConflictError,
  IvmOfflineError,
  IvmValidationError,
  Schema,
  isIvmAuthError,
  isIvmConflictError,
  isIvmOfflineError,
  isIvmValidationError,
} from "@doeixd/uivm-core";
import {
  createClient,
  createDb,
  createFormHandler,
  createId,
  createInMemoryTransport,
  createMemoryHarness,
  createMemoryUrlAdapter,
  createOfflineTransport,
  createServer,
  dehydrateCut,
  defineAction,
  defineDerivedView,
  defineSurface,
  defineView,
  eq,
  hydrateClient,
  implementAction,
  localSingleton,
  localTable,
  param,
  resolveTestSurface,
  safeRedirectUrl,
  table,
  type StorageLike,
} from "../src/index.js";
import { defineRoute, defineRouter, notFound, redirect } from "../src/router.js";

interface Task {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

interface VersionedDoc {
  id: string;
  tenantId: string;
  title: string;
  version?: number;
}

describe("Production Primitives — Planner & Protocol (Phases 1-4)", () => {
  describe("1. mounted.loading(), mounted.hasMore(), loadMore(), and DerivedView delegation", () => {
    it("starts loading() === true on cold remote cut and flips to false on first frame even when empty", async () => {
      const tasks = table<Task>("tasks", { key: "id" });
      const allTasks = defineView({
        name: "coldEmptyTasks",
        tables: { tasks },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .select(({ tasks: row }) => ({ id: row.id, title: row.title, done: row.done }))
            .orderBy(({ tasks: row }) => row.id),
      });

      const harness = createMemoryHarness({
        views: [allTasks],
        tables: [tasks],
        initialData: { tasks: [] },
      });

      const loadingHistory: boolean[] = [];
      const mounted = harness.client.mount(allTasks);
      expect(mounted.loading()).toBe(true);
      const unsub = mounted.loading.subscribe((v) => loadingHistory.push(v));

      await harness.flush();
      expect(mounted.loading()).toBe(false);
      expect(mounted.rows.keys()).toEqual([]);
      expect(loadingHistory).toEqual([false]);

      unsub();
      mounted.dispose();
      await harness.dispose();
      expect(harness.server.stats().activeCuts).toBe(0);
    });

    it("starts loading() === false immediately on local-only views", async () => {
      const notes = localTable<{ id: string; body: string }>("notes", { key: "id" });
      const localNotes = defineView({
        name: "localNotesOnly",
        tables: { notes },
        query: (q, t) =>
          q
            .from({ notes: t.notes })
            .select(({ notes: n }) => ({ id: n.id, body: n.body }))
            .orderBy(({ notes: n }) => n.id),
      });

      const harness = createMemoryHarness({
        views: [localNotes],
        tables: [],
        localTables: [notes],
      });

      const mounted = harness.client.mount(localNotes);
      expect(mounted.loading()).toBe(false);
      expect(mounted.hasMore()).toBe(false);
      expect(harness.server.stats().subscribeCount).toBe(0);

      mounted.dispose();
      await harness.dispose();
      expect(harness.server.stats().activeCuts).toBe(0);
    });

    it("starts loading() === false for SSR-hydrated empty table and resets to true after expireHydration()", async () => {
      const tasks = table<Task>("tasks", { key: "id" });
      const route = localSingleton("route", { projectId: "p-empty" });
      const projectTasks = defineView({
        name: "hydratedProjectTasks",
        tables: { tasks, route },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .innerJoin({ route: t.route }, ({ tasks: row, route: r }) =>
              eq(row.projectId, r.projectId),
            )
            .select(({ tasks: row }) => ({ id: row.id, title: row.title }))
            .orderBy(({ tasks: row }) => row.id),
      });

      const wire = createInMemoryTransport();
      const server = createServer({
        transport: wire.server,
        views: [projectTasks],
        tables: [tasks],
        initialData: {
          tasks: [{ id: "t2", projectId: "p-other", title: "Other project", done: false }],
        },
      });

      const client = createClient({
        transport: wire.client,
        views: [projectTasks],
        localTables: [route],
      });

      // Hydrate empty result for p-empty
      const snap = dehydrateCut(server, projectTasks, { "route.projectId": ["p-empty"] });
      expect(snap.tables.tasks).toEqual([]);
      hydrateClient(client, snap);

      const firstMount = client.mount(projectTasks);
      expect(firstMount.loading()).toBe(false);
      await wire.idle();
      expect(firstMount.rows.keys()).toEqual([]);

      // Expire hydration (as router does on first client navigation)
      (client as unknown as { expireHydration(): void }).expireHydration();
      firstMount.dispose();
      await wire.idle();

      // Switch to an unhydrated project and mount a fresh cut -> starts loading() === true!
      client.singleton(route).set({ projectId: "p-other" });
      const secondMount = client.mount(projectTasks);
      expect(secondMount.loading()).toBe(true);
      await wire.idle();
      expect(secondMount.loading()).toBe(false);
      expect(secondMount.rows.keys()).toEqual(["t2"]);

      secondMount.dispose();
      await wire.idle();
      expect(server.stats().activeCuts).toBe(0);
      client.dispose();
      server.close();
    });

    it("tracks hasMore() across .limit(2) / loadMore(2) and delegates loading() & hasMore() through DerivedView", async () => {
      const tasks = table<Task>("tasks", { key: "id" });
      const limitedTasks = defineView({
        name: "limitedTasks",
        tables: { tasks },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .select(({ tasks: row }) => ({ id: row.id, title: row.title, done: row.done }))
            .orderBy(({ tasks: row }) => row.id)
            .limit(2),
      });

      const openDerived = defineDerivedView({
        name: "openDerivedTasks",
        from: limitedTasks,
        filter: (row) => !row.done,
      });

      const harness = createMemoryHarness({
        views: [limitedTasks],
        tables: [tasks],
        initialData: {
          tasks: [
            { id: "t1", projectId: "p1", title: "One", done: false },
            { id: "t2", projectId: "p1", title: "Two", done: true },
            { id: "t3", projectId: "p1", title: "Three", done: false },
          ],
        },
      });

      const derived = harness.client.mount(openDerived);
      expect(derived.loading()).toBe(true);
      expect(derived.hasMore()).toBe(false);

      await harness.flush();

      // Server has 3 rows, window is 2 -> hasMore() === true, loading() === false
      expect(derived.loading()).toBe(false);
      expect(derived.hasMore()).toBe(true);
      expect(derived.parent.hasMore()).toBe(true);
      expect(derived.parent.rows.keys()).toEqual(["t1", "t2"]);
      expect(derived.rows.keys()).toEqual(["t1"]);

      // Expand limit by 2 (window becomes 4 >= 3) -> hasMore() flips to false
      derived.loadMore(2);
      await harness.flush();

      expect(derived.hasMore()).toBe(false);
      expect(derived.parent.hasMore()).toBe(false);
      expect(derived.parent.rows.keys()).toEqual(["t1", "t2", "t3"]);
      expect(derived.rows.keys()).toEqual(["t1", "t3"]);

      derived.dispose();
      await harness.flush();
      expect(harness.server.stats().activeCuts).toBe(0);
      await harness.dispose();
    });
  });

  describe("2. defineAction + implementAction + client.action + defineSurface({ actions })", () => {
    it("enforces input validation, authorize gate, causal watermark ordering, and Surface action bindings", async () => {
      const tasks = table<Task>("tasks", { key: "id" });
      const allTasks = defineView({
        name: "actionTasks",
        tables: { tasks },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .select(({ tasks: row }) => ({ id: row.id, title: row.title, done: row.done }))
            .orderBy(({ tasks: row }) => row.id),
      });

      const createTaskAction = defineAction({
        name: "tasks.create",
        input: Schema.Struct({
          id: Schema.String.check(Schema.isMinLength(1)),
          title: Schema.String.check(Schema.isMinLength(3)),
        }),
        output: Schema.Struct({
          id: Schema.String,
        }),
      });

      let handlerCalls = 0;
      const createTaskImpl = implementAction(createTaskAction, {
        authorize: ({ session }) => (session as { role?: string } | undefined)?.role === "admin",
        handler: async ({ input, server }) => {
          handlerCalls++;
          server.insert(tasks, {
            id: input.id,
            projectId: "p1",
            title: input.title,
            done: false,
          });
          return { id: input.id };
        },
      });

      // A. Unauthorized session -> IvmAuthError before handler runs
      {
        const harness = createMemoryHarness({
          views: [allTasks],
          tables: [tasks],
          server: { session: { role: "guest" }, actions: [createTaskImpl] },
        });
        let caught: unknown;
        try {
          await harness.client.action(createTaskAction, { id: "t-unauth", title: "Blocked" });
        } catch (err) {
          caught = err;
        }
        expect(isIvmAuthError(caught)).toBe(true);
        expect(caught).toBeInstanceOf(IvmAuthError);
        expect(handlerCalls).toBe(0);
        await harness.dispose();
      }

      // B. Authorized session -> validation error with issues + causal watermark ordering + Surface binding
      const harness = createMemoryHarness({
        views: [allTasks],
        tables: [tasks],
        server: { session: { role: "admin" }, actions: [createTaskImpl] },
      });

      const surface = defineSurface(
        {
          views: { tasks: allTasks },
          actions: { createTask: createTaskAction },
        },
        (req) => req,
      );
      const resolved = surface.resolve(harness.client);
      await harness.flush();

      // 1) Input validation failure -> structured IvmValidationError with issues
      let valErr: unknown;
      try {
        await resolved.req.actions.createTask({ id: "", title: "no" });
      } catch (err) {
        valErr = err;
      }
      expect(isIvmValidationError(valErr)).toBe(true);
      expect(valErr).toBeInstanceOf(IvmValidationError);
      expect((valErr as IvmValidationError).issues?.length).toBeGreaterThan(0);
      expect(handlerCalls).toBe(0);

      // 2) Causal watermark ordering invariant:
      // Immediately upon `await action(...)` resolving, mounted view ALREADY has the inserted row (0 extra flushes!)
      const output = await resolved.req.actions.createTask({
        id: "t-causal",
        title: "Causal Order",
      });
      expect(output).toEqual({ id: "t-causal" });
      expect(handlerCalls).toBe(1);
      expect(resolved.req.views.tasks.rows.keys()).toEqual(["t-causal"]);
      expect(resolved.req.views.tasks.value("t-causal")?.title).toBe("Causal Order");

      resolved.dispose();
      await harness.flush();
      expect(harness.server.stats().activeCuts).toBe(0);
      await harness.dispose();
    });

    it("rejects non-idempotent actions immediately with IvmOfflineError while queueing idempotent actions FIFO", async () => {
      const log: string[] = [];

      const chargeAction = defineAction({
        name: "billing.charge",
        input: Schema.Struct({ amount: Schema.Number }),
        output: Schema.Struct({ charged: Schema.Number }),
        // idempotent defaults to false
      });

      const syncPreferenceAction = defineAction({
        name: "prefs.sync",
        input: Schema.Struct({ tag: Schema.String }),
        output: Schema.Struct({ tag: Schema.String }),
        idempotent: true,
      });

      const wire = createInMemoryTransport();
      const server = createServer({
        transport: wire.server,
        views: [],
        tables: [],
        actions: [
          implementAction(chargeAction, {
            handler: ({ input }) => {
              log.push(`charge:${input.amount}`);
              return { charged: input.amount };
            },
          }),
          implementAction(syncPreferenceAction, {
            handler: ({ input }) => {
              log.push(`sync:${input.tag}`);
              return { tag: input.tag };
            },
          }),
        ],
      });

      const offline = createOfflineTransport(wire.client, { autoDetectOnline: false });
      const client = createClient({ transport: offline, views: [] });

      // Go offline
      offline.setOnline(false);

      // Non-idempotent action rejects immediately with IvmOfflineError and is NOT queued
      let offlineErr: unknown;
      try {
        await client.action(chargeAction, { amount: 99 });
      } catch (err) {
        offlineErr = err;
      }
      expect(isIvmOfflineError(offlineErr)).toBe(true);
      expect(offlineErr).toBeInstanceOf(IvmOfflineError);
      expect(offline.queuedCount()).toBe(0);

      // Idempotent actions queue offline and replay FIFO on reconnect
      const p1 = client.action(syncPreferenceAction, { tag: "first" });
      const p2 = client.action(syncPreferenceAction, { tag: "second" });
      expect(offline.queuedCount()).toBe(2);
      expect(log).toEqual([]);

      offline.setOnline(true);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({ tag: "first" });
      expect(r2).toEqual({ tag: "second" });
      expect(log).toEqual(["sync:first", "sync:second"]);
      expect(offline.queuedCount()).toBe(0);

      client.dispose();
      offline.close();
      server.close();
    });
  });

  describe("3. versionColumn optimistic concurrency, RLS safety, and atomic batch rollback", () => {
    it("initializes version=1, auto-increments on update, rejects stale updates with IvmConflictError, enforces RLS on currentRow, and rolls back batches atomically", async () => {
      const docs = table<VersionedDoc>("docs", {
        key: "id",
        versionColumn: "version",
        scope: ({ session }) => {
          const tenant = (session as { tenantId?: string } | undefined)?.tenantId;
          return (row) => !tenant || row.tenantId === tenant;
        },
      });

      const allDocs = defineView({
        name: "versionedDocs",
        tables: { docs },
        query: (q, t) =>
          q
            .from({ docs: t.docs })
            .select(({ docs: d }) => ({
              id: d.id,
              tenantId: d.tenantId,
              title: d.title,
              version: d.version,
            }))
            .orderBy(({ docs: d }) => d.id),
      });

      // Part A: Insert initializes version to 1; update increments to 2; stale client update gets IvmConflictError with currentRow
      {
        const wire = createInMemoryTransport();
        const server = createServer({
          transport: wire.server,
          views: [allDocs],
          tables: [docs],
          session: { tenantId: "tenant-a" },
        });
        const offline = createOfflineTransport(wire.client, { autoDetectOnline: false });
        const client = createClient({ transport: offline, views: [allDocs] });
        const mounted = client.mount(allDocs);
        await wire.idle();

        // Insert without version -> server initializes numeric version to 1
        await client.tx.insert(docs, { id: "d1", tenantId: "tenant-a", title: "Draft 1" }).when("settled");
        await wire.idle();
        expect(mounted.value("d1")?.version).toBe(1);

        // Normal update -> server auto-increments version to 2
        await client.tx.patch(docs, "d1", { title: "Draft 2" }).when("settled");
        await wire.idle();
        expect(mounted.value("d1")?.version).toBe(2);

        // Insert a second row d2 at version 1
        await client.tx.insert(docs, { id: "d2", tenantId: "tenant-a", title: "V1" }).when("settled");
        await wire.idle();
        expect(mounted.value("d2")?.version).toBe(1);

        // Simulate stale concurrent update: pause client offline while server bumps d2 to version 2
        offline.setOnline(false);
        const staleTx = client.tx.patch(docs, "d2", { title: "Stale client edit" });
        // Server advances d2 from version 1 -> 2
        server.update(docs, "d2", { id: "d2", tenantId: "tenant-a", title: "Server v2", version: 1 });

        offline.setOnline(true);
        let conflictErr: unknown;
        try {
          await staleTx.settled;
        } catch (err) {
          conflictErr = err;
        }
        await wire.idle();

        expect(isIvmConflictError(conflictErr)).toBe(true);
        expect(conflictErr).toBeInstanceOf(IvmConflictError);
        const ce = conflictErr as IvmConflictError;
        expect(ce.expectedVersion).toBe(1);
        expect(ce.actualVersion).toBe(2);
        expect(ce.currentRow).toEqual({
          id: "d2",
          tenantId: "tenant-a",
          title: "Server v2",
          version: 2,
        });
        // Client entry is epistemically Failure with previousSuccess rolled back to server's authoritative v2 row
        const d2Entry = mounted.rows.get("d2")!;
        expect(AsyncResult.isFailure(d2Entry)).toBe(true);
        if (AsyncResult.isFailure(d2Entry)) {
          expect(d2Entry.previousSuccess._tag).toBe("Some");
          if (d2Entry.previousSuccess._tag === "Some") {
            expect(d2Entry.previousSuccess.value.value).toEqual({
              id: "d2",
              tenantId: "tenant-a",
              title: "Server v2",
              version: 2,
            });
          }
        }

        // Part C: tx.batch with a version mismatch rolls back atomically (neither d3 insert nor d2 update commits!)
        offline.setOnline(false);
        const staleBatch = client.tx.batch((tx) => {
          tx.insert(docs, { id: "d3", tenantId: "tenant-a", title: "Should rollback" });
          tx.patch(docs, "d2", { title: "Stale batch edit" }); // client thinks d2 is version 2
        });
        // Server bumps d2 to version 3 before batch reaches server
        server.update(docs, "d2", { id: "d2", tenantId: "tenant-a", title: "Server v3", version: 2 });

        const lsnBeforeBatch = server.stats().lsn;
        offline.setOnline(true);
        let batchErr: unknown;
        try {
          await staleBatch.settled;
        } catch (err) {
          batchErr = err;
        }
        await wire.idle();

        expect(isIvmConflictError(batchErr)).toBe(true);
        expect((batchErr as IvmConflictError).expectedVersion).toBe(2);
        expect((batchErr as IvmConflictError).actualVersion).toBe(3);
        expect(server.stats().lsn).toBe(lsnBeforeBatch);
        expect(server.inspect().tables.docs).toBe(2); // d3 was NOT inserted!
        expect(mounted.rows.keys()).toEqual(["d1", "d2"]);
        const d2AfterBatch = mounted.rows.get("d2")!;
        expect(AsyncResult.isFailure(d2AfterBatch)).toBe(true);
        if (AsyncResult.isFailure(d2AfterBatch) && d2AfterBatch.previousSuccess._tag === "Some") {
          expect(d2AfterBatch.previousSuccess.value.value.title).toBe("Server v3");
          expect(d2AfterBatch.previousSuccess.value.value.version).toBe(3);
        }

        mounted.dispose();
        await wire.idle();
        expect(server.stats().activeCuts).toBe(0);
        client.dispose();
        offline.close();
        server.close();
      }

      // Part B: RLS isolation — when `scope` hides the row from caller's session, IvmConflictError omits currentRow!
      {
        const wire = createInMemoryTransport();
        const server = createServer({
          transport: wire.server,
          views: [allDocs],
          tables: [docs],
          session: { tenantId: "tenant-b" },
          initialData: {
            docs: [{ id: "secret-1", tenantId: "tenant-a", title: "Top Secret", version: 2 }],
          },
        });

        // Send a direct stale mutate message with baseVersion: 1 from a tenant-b session
        const frames: any[] = [];
        const unsub = wire.client.onMessage((msg) => {
          if (msg.type === "frame" && msg.frame.cutId === "@ack") frames.push(msg.frame);
        });
        wire.client.send({
          type: "mutate",
          clientSeq: 1,
          table: "docs",
          op: "update",
          key: "secret-1",
          row: { id: "secret-1", tenantId: "tenant-a", title: "Attempted overwrite", version: 1 },
          baseVersion: 1,
        });
        await wire.idle();
        unsub();

        expect(frames.length).toBe(1);
        const delta = frames[0].deltas[0];
        expect(AsyncResult.isFailure(delta.value)).toBe(true);
        const err = delta.value.cause.reasons[0]?.error;
        expect(isIvmConflictError(err)).toBe(true);
        expect(err.expectedVersion).toBe(1);
        expect(err.actualVersion).toBe(2);
        // CRITICAL RLS INVARIANT: currentRow MUST be omitted (undefined)!
        expect(err.currentRow).toBeUndefined();

        server.close();
      }
    });
  });

  describe("4. client.resetSession({ clearLocal, storagePrefix })", () => {
    it("evicts warm parked BFCache cuts, clears non-kept local tables while preserving kept ones, and re-prefixes persisted keys", async () => {
      const tasks = table<Task>("tasks", { key: "id" });
      const theme = localSingleton("theme", { mode: "light" }, { persist: true });
      const filters = localSingleton("filters", { search: "" }, { persist: true });
      const scratch = localTable<{ id: string; note: string }>("scratch", {
        key: "id",
        persist: true,
      });

      const db = createDb({ tasks, theme, filters, scratch });
      const tasksView = defineView({
        name: "resetSessionTasks",
        tables: { tasks },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .select(({ tasks: row }) => ({ id: row.id, title: row.title }))
            .orderBy(({ tasks: row }) => row.id),
      });

      const store = new Map<string, string>();
      const storage: StorageLike = {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => {
          store.set(k, v);
        },
        removeItem: (k) => {
          store.delete(k);
        },
      };

      const wire = createInMemoryTransport();
      const server = createServer({
        transport: wire.server,
        views: [tasksView],
        tables: db,
        initialData: {
          tasks: [{ id: "t1", projectId: "p1", title: "Tenant A Task", done: false }],
        },
      });

      const client = db.createClient({
        transport: wire.client,
        views: [tasksView],
        persist: storage,
      });

      // Populate local tables & singletons
      client.db.theme.set({ mode: "dark" });
      client.db.filters.set({ search: "secret-query" });
      client.db.scratch.insert({ id: "s1", note: "User A draft" });
      expect(store.has("uivm:local:theme")).toBe(true);
      expect(store.has("uivm:local:filters")).toBe(true);
      expect(store.has("uivm:local:scratch")).toBe(true);

      // Mount a view and park it in BFCache
      const mounted = client.mount(tasksView);
      await wire.idle();
      expect(server.stats().activeCuts).toBe(1);
      client.park(mounted, { ttlMs: 30_000 });
      expect(client.inspect().preloadCount).toBe(1);
      expect(server.stats().activeCuts).toBe(1);

      const events: string[] = [];
      const unsubEvents = client.subscribeEvents((ev) => events.push(ev.type));

      // Reset session on user switch: preserve `theme`, clear other local tables, re-prefix storage!
      client.resetSession({
        clearLocal: { keep: [theme] },
        storagePrefix: "uivm:user_b:",
      });
      await wire.idle();

      // 1. Parked BFCache cut evicted on client AND unsubscribed on server!
      expect(client.inspect().preloadCount).toBe(0);
      expect(client.activeCuts()).toBe(0);
      expect(server.stats().activeCuts).toBe(0);

      // 2. Non-kept local tables cleared & singletons re-seeded, while `theme` is preserved!
      expect(client.db.theme.get()).toEqual({ mode: "dark" });
      expect(client.db.filters.get()).toEqual({ search: "" });
      expect(client.localTable(scratch)?.toArray).toEqual([]);
      expect(store.has("uivm:local:theme")).toBe(true);
      expect(store.has("uivm:local:filters")).toBe(false);
      expect(store.has("uivm:local:scratch")).toBe(false);

      // 3. Subsequent writes to non-kept persisted tables write under the new storagePrefix!
      client.db.filters.set({ search: "user-b-query" });
      client.db.scratch.insert({ id: "s2", note: "User B draft" });
      expect(store.has("uivm:user_b:uivm:local:filters")).toBe(true);
      expect(store.has("uivm:user_b:uivm:local:scratch")).toBe(true);
      expect(store.has("uivm:local:filters")).toBe(false);
      expect(events).toContain("session:reset");

      unsubEvents();
      client.dispose();
      await wire.idle();
      expect(server.stats().activeCuts).toBe(0);
      server.close();
    });
  });

  describe("5. Declarative defineView({ params }) + table({ defaultId }) + resolveTestSurface", () => {
    it("binds t.$params automatically, generates IDs via defaultId: createId, and passes resolveTestSurface assertClean", async () => {
      const tasks = table<Task>("tasks", {
        key: "id",
        defaultId: createId,
      });

      const byProject = defineView({
        name: "declarativeProjectTasks",
        tables: { tasks },
        params: {
          projectId: param.string("p1"),
        },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .innerJoin({ $params: t.$params }, ({ tasks: row, $params: p }) =>
              eq(row.projectId, p.projectId),
            )
            .select(({ tasks: row }) => ({
              id: row.id,
              projectId: row.projectId,
              title: row.title,
              done: row.done,
            }))
            .orderBy(({ tasks: row }) => row.id),
      });

      const TasksSurface = defineSurface(
        {
          views: { tasks: byProject },
          writes: { tasks },
        },
        (req) => req,
      );

      const testSurface = await resolveTestSurface(TasksSurface, {
        initialData: {
          tasks: [
            { id: "t1", projectId: "p1", title: "Core Task", done: false },
            { id: "t2", projectId: "p2", title: "Other Project Task", done: false },
          ],
        },
      });

      // Default param ("p1") filters automatically!
      expect(testSurface.req.views.tasks.rows.keys()).toEqual(["t1"]);

      // Switching `$params` updates the cut reactively!
      const routeColl = testSurface.client.localTable("__uivm_route")!;
      routeColl.update("singleton", (draft: any) => {
        draft.projectId = "p2";
      });
      await testSurface.flush();
      expect(testSurface.req.views.tasks.rows.keys()).toEqual(["t2"]);

      // `table({ defaultId: createId })` generates an ID automatically when omitted/empty
      await testSurface.req.writes.tasks
        .insert({ id: "", projectId: "p2", title: "Auto ID Task", done: false })
        .when("settled");
      await testSurface.flush();
      const rows = testSurface.req.views.tasks.values();
      expect(rows.length).toBe(2);
      const autoRow = rows.find((r) => r.title === "Auto ID Task");
      expect(autoRow).toBeDefined();
      expect(autoRow!.id.length).toBeGreaterThan(5);

      // assertClean: true verifies 0 leaked client & server cuts
      await testSurface.dispose({ assertClean: true });
      expect(testSurface.server.stats().activeCuts).toBe(0);
    });
  });

  describe("6. routerDef.resolve(server, url, { session }) — redirects, loop protection, 404s, and head merging", () => {
    it("resolves redirects, catches redirect loops (> 8 hops), returns 404 for unmatched/notFound(), and merges route head with titleTemplate", async () => {
      const tasks = table<Task>("tasks", { key: "id" });
      const route = localSingleton("route", { projectId: "p1" });
      const tasksView = defineView({
        name: "routerResolveTasks",
        tables: { tasks, route },
        query: (q, t) =>
          q
            .from({ tasks: t.tasks })
            .innerJoin({ route: t.route }, ({ tasks: row, route: r }) =>
              eq(row.projectId, r.projectId),
            )
            .select(({ tasks: row }) => ({ id: row.id, title: row.title })),
      });

      const EmptySurface = defineSurface({}, () => null);
      const TasksSurface = defineSurface({ views: { tasks: tasksView } }, () => null);
      const NotFoundSurface = defineSurface({}, () => null);

      const routerDef = defineRouter({
        routeTable: route,
        notFoundSurface: NotFoundSurface,
        routes: [
          defineRoute({
            id: "login",
            path: "/login",
            surface: EmptySurface,
            head: { title: "Sign In" },
          }),
          defineRoute({
            id: "settings",
            path: "/settings",
            surface: EmptySurface,
            beforeEnter: ({ session }) => {
              if (!(session as { userId?: string } | undefined)?.userId) {
                return redirect("/login");
              }
            },
          }),
          defineRoute({
            id: "loopA",
            path: "/loop-a",
            surface: EmptySurface,
            beforeEnter: () => redirect("/loop-b"),
          }),
          defineRoute({
            id: "loopB",
            path: "/loop-b",
            surface: EmptySurface,
            beforeEnter: () => redirect("/loop-a"),
          }),
          defineRoute({
            id: "project",
            path: "/projects/:projectId",
            surface: EmptySurface,
            head: ({ params }) => ({
              titleTemplate: `%s · ${params.projectId} — Pulse`,
              meta: [
                { name: "description", content: "Default project description" },
                { property: "og:site_name", content: "Pulse" },
              ],
            }),
            children: [
              defineRoute({
                id: "projectTasks",
                path: "tasks",
                surface: TasksSurface,
                beforeEnter: ({ params }) => {
                  if (params.projectId === "missing") return notFound("Project not found");
                },
                head: {
                  title: "Tasks",
                  meta: [{ name: "description", content: "Live task list" }],
                },
              }),
            ],
          }),
        ] as const,
      });

      const wire = createInMemoryTransport();
      const server = createServer({
        transport: wire.server,
        views: [tasksView],
        tables: [tasks],
        initialData: {
          tasks: [{ id: "t1", projectId: "core", title: "Ship router", done: false }],
        },
      });

      // 1. beforeEnter returning redirect("/login") -> 302 redirect
      const redir = await routerDef.resolve(server, "/settings", { session: undefined });
      expect(redir).toEqual({
        kind: "redirect",
        status: 302,
        location: "/login",
      });

      // Authorized session passes through settings -> 200 ok
      const authed = await routerDef.resolve(server, "/settings", {
        session: { userId: "u1" },
      });
      expect(authed.kind).toBe("ok");
      expect(authed.status).toBe(200);

      // 2. Redirect loop protection (> 8 hops throws descriptive error)
      await expect(routerDef.resolve(server, "/loop-a")).rejects.toThrow(
        /Maximum router redirects/,
      );

      // 3. Unmatched URL with notFoundSurface -> 404
      const unmatched = await routerDef.resolve(server, "/does/not/exist");
      expect(unmatched.kind).toBe("notFound");
      expect(unmatched.status).toBe(404);
      expect(unmatched.match.notFound).toBe(true);

      // 4. beforeEnter returning notFound() -> 404 with message
      const explicitNf = await routerDef.resolve(server, "/projects/missing/tasks");
      expect(explicitNf.kind).toBe("notFound");
      expect(explicitNf.status).toBe(404);
      if (explicitNf.kind === "notFound") {
        expect(explicitNf.message).toBe("Project not found");
      }

      // 5. Merging route head descriptors outer -> inner with titleTemplate (%s) & meta deduplication
      const ok = await routerDef.resolve(server, "/projects/core/tasks");
      expect(ok.kind).toBe("ok");
      if (ok.kind === "ok") {
        expect(ok.status).toBe(200);
        expect(ok.head.title).toBe("Tasks · core — Pulse");
        expect(ok.head.meta).toHaveLength(2);
        expect(ok.head.meta).toContainEqual({ name: "description", content: "Live task list" });
        expect(ok.head.meta).toContainEqual({ property: "og:site_name", content: "Pulse" });
        expect(ok.snapshot.tables.tasks?.map((r) => r.id)).toEqual(["t1"]);
      }

      server.close();
    });
  });

  describe("7. createFormHandler — progressively enhanced HTML FormData & JSON form endpoint", () => {
    it("handles Table and ActionImpl forms with validation, authorize, 303 PRG redirect, JSON negotiation, and safeRedirectUrl", async () => {
      const notes = table<{ id: string; title: string }>("notes", {
        key: "id",
        defaultId: createId,
        validate: (row) =>
          row.title.trim().length >= 3 ? true : [{ path: "title", message: "Title min 3 chars" }],
        authorize: ({ session }) => (session as { role?: string } | undefined)?.role === "admin",
      });
      const pingAction = defineAction({
        name: "notes.ping",
        input: Schema.Struct({ text: Schema.String }),
        output: Schema.Struct({ echoed: Schema.String }),
      });
      const pingImpl = implementAction(pingAction, {
        handler: ({ input }) => ({ echoed: input.text.toUpperCase() }),
      });

      const notesView = defineView({
        name: "formNotes",
        tables: { notes },
        query: (q, t) => q.from({ notes: t.notes }).orderBy(({ notes: n }) => n.id),
      });

      const harness = createMemoryHarness({
        views: [notesView],
        tables: [notes],
      });

      const formHandler = createFormHandler(harness.server, {
        getSession: (req) => ({ role: req.headers.get("x-role") ?? "guest" }),
        forms: {
          note: {
            table: notes,
            redirectTo: "/notes?created=1",
          },
          ping: pingImpl,
        },
      });

      // 1. safeRedirectUrl blocks open redirects & javascript: URLs
      expect(safeRedirectUrl("/notes?ok=1")).toBe("/notes?ok=1");
      expect(safeRedirectUrl("//evil.com/phish")).toBe("/");
      expect(safeRedirectUrl("javascript:alert(1)")).toBe("/");

      // 2. Method enforcement (GET -> 405)
      const getRes = await formHandler.handle(new Request("http://localhost/api/uivm/form/note"));
      expect(getRes.status).toBe(405);

      // 3. Unauthorized POST -> 403
      const unauthBody = new URLSearchParams({ title: "Hello world" });
      const unauthRes = await formHandler.handle(
        new Request("http://localhost/api/uivm/form/note", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: unauthBody,
        }),
      );
      expect(unauthRes.status).toBe(403);

      // 4. Validation failure -> 400 with structured issues
      const badRes = await formHandler.handle(
        new Request("http://localhost/api/uivm/form/note", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
            "x-role": "admin",
          },
          body: new URLSearchParams({ title: "no" }),
        }),
      );
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as any;
      expect(badJson.ok).toBe(false);
      expect(badJson.error._tag).toBe("IvmValidationError");

      // 5. HTML browser form POST -> inserts into live server & responds 303 See Other!
      const mounted = harness.client.mount(notesView);
      await harness.flush();
      const htmlRes = await formHandler.handle(
        new Request("http://localhost/api/uivm/form/note", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "text/html",
            "x-role": "admin",
          },
          body: new URLSearchParams({ title: "Progressive Form Note" }),
        }),
      );
      expect(htmlRes.status).toBe(303);
      expect(htmlRes.headers.get("location")).toBe("/notes?created=1");
      await harness.flush();
      expect(mounted.values().map((n) => n.title)).toEqual(["Progressive Form Note"]);

      // 6. ActionImpl form entry with JSON response negotiation
      const actRes = await formHandler.handle(
        new Request("http://localhost/api/uivm/form/ping", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ text: "hello" }),
        }),
      );
      expect(actRes.status).toBe(200);
      expect(await actRes.json()).toEqual({ ok: true, value: { echoed: "HELLO" } });

      mounted.dispose();
      await harness.dispose();
    });
  });

  describe("8. router.invalidateLoader(routeId?) — stale-while-revalidate loader refresh", () => {
    it("marks active loader waiting while keeping previous Success value, refreshes data, and evicts inactive cached loaders", async () => {
      let projectLoadCount = 0;
      let otherLoadCount = 0;
      let releaseSecondLoad: (() => void) | undefined;

      const routerDef = defineRouter({
        routes: [
          defineRoute({
            id: "project",
            path: "/projects/:projectId",
            loader: async ({ params }) => {
              projectLoadCount++;
              if (projectLoadCount === 2) {
                await new Promise<void>((resolve) => {
                  releaseSecondLoad = resolve;
                });
              }
              return { projectId: params.projectId, loadCount: projectLoadCount };
            },
          }),
          defineRoute({
            id: "other",
            path: "/other",
            loader: async () => {
              otherLoadCount++;
              return { otherLoadCount };
            },
          }),
        ] as const,
      });

      const harness = createMemoryHarness({ views: [], tables: [] });
      const adapter = createMemoryUrlAdapter("/projects/p1");
      const router = routerDef.createClientRouter(harness.client, { adapter });

      // Wait for initial load
      await router.load();
      const layerKey = router.current().chain[0]!.loaderKey;
      const initialState = router.getLoaderState(layerKey);
      expect(AsyncResult.isSuccess(initialState) && (initialState.value as any).loadCount).toBe(1);

      // Prefetch `/other` so it's cached as an inactive entry
      router.prefetch("other");
      await new Promise((r) => setTimeout(r, 10));
      expect(otherLoadCount).toBe(1);

      // Invalidate `project` -> immediately transitions to waiting=true while preserving loadCount=1!
      const invPromise = router.invalidateLoader("project");
      const midState = router.getLoaderState(layerKey);
      expect(AsyncResult.isSuccess(midState)).toBe(true);
      expect(midState.waiting).toBe(true);
      if (AsyncResult.isSuccess(midState)) {
        expect((midState.value as any).loadCount).toBe(1);
      }

      await Promise.resolve();
      releaseSecondLoad!();
      await invPromise;
      const settledState = router.getLoaderState(layerKey);
      expect(AsyncResult.isSuccess(settledState)).toBe(true);
      expect(settledState.waiting).toBe(false);
      if (AsyncResult.isSuccess(settledState)) {
        expect((settledState.value as any).loadCount).toBe(2);
      }

      // Global invalidateLoader() evicts inactive `/other` cache so navigating there reloads!
      await router.invalidateLoader("other");
      router.navigate("other");
      await router.load();
      expect(otherLoadCount).toBe(2);

      router.dispose();
      await harness.dispose();
    });
  });
});
