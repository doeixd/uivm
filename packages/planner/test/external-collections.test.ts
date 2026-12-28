import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
  type Collection,
  type CollectionConfig,
  type UtilsRecord,
} from "@tanstack/db";
import { describe, expect, it } from "vitest";
import {
  count,
  createClient,
  createDb,
  createInMemoryTransport,
  createServer,
  dehydrateCut,
  defineDerivedView,
  defineView,
  eq,
  fromCollection,
  localSingleton,
  localTable,
  table,
} from "../src/index.js";

interface CatalogItem {
  readonly id: string;
  readonly category: string;
  readonly name: string;
  readonly price: number;
}

interface ProjectRow {
  readonly id: string;
  readonly name: string;
}

interface IssueRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly tenant: string;
}

/**
 * Helper mimicking external TanStack DB sync collections such as
 * `@tanstack/electric-db-collection`, `@tanstack/powersync-db-collection`,
 * `@tanstack/query-db-collection`, or a PGlite-backed Collection.
 */
function createExternalSyncedCollection<Row extends { readonly id: string }>(
  id: string,
  initialRows: readonly Row[] = [],
) {
  let syncApi: {
    begin(): void;
    write(msg: any): void;
    commit(): void;
    markReady(): void;
  } | null = null;
  let cleanedUp = false;

  const collection = createCollection({
    id,
    getKey: (row: Row) => row.id,
    startSync: true,
    autoIndex: "eager",
    defaultIndexType: BasicIndex,
    sync: {
      sync(params: any) {
        syncApi = params;
        if (initialRows.length > 0) {
          params.begin();
          for (const row of initialRows) {
            params.write({ type: "insert", value: { ...row } });
          }
          params.commit();
        }
        params.markReady();
        return () => {
          cleanedUp = true;
        };
      },
    },
  } as unknown as CollectionConfig<Row, string, never, UtilsRecord>) as unknown as Collection<
    Row,
    string
  >;

  return {
    collection,
    wasCleanedUp: () => cleanedUp,
    pushExternal(
      ops: ReadonlyArray<
        | { readonly type: "insert" | "update"; readonly value: Row }
        | { readonly type: "delete"; readonly key: string }
      >,
    ) {
      if (!syncApi) throw new Error("Sync not started");
      syncApi.begin();
      for (const op of ops) {
        if (op.type === "delete") {
          syncApi.write({ type: "delete", key: op.key });
        } else {
          syncApi.write({ type: op.type, value: { ...op.value } });
        }
      }
      syncApi.commit();
    },
  };
}

function createWritableExternalCollection<Row extends { readonly id: string }>(
  id: string,
  initialData: readonly Row[] = [],
): Collection<Row, string> {
  const collection = createCollection(
    localOnlyCollectionOptions({
      id,
      getKey: (row: Row) => row.id,
      autoIndex: "eager",
      defaultIndexType: BasicIndex,
      initialData: initialData.map((r) => ({ ...r })),
    } as any) as unknown as CollectionConfig<Row, string, never, UtilsRecord>,
  ) as unknown as Collection<Row, string>;
  if (collection.status === "idle") collection.startSyncImmediate();
  return collection;
}

describe("External TanStack DB Collections (fromCollection & ServerConfig.collections)", () => {
  it("client: fromCollection wraps an external synced Collection, joins with localSingleton & derived views, and stays intact across resetSession/dispose", async () => {
    const ext = createExternalSyncedCollection<CatalogItem>("electric:catalog", [
      { id: "c1", category: "db", name: "Postgres", price: 10 },
      { id: "c2", category: "ui", name: "SolidJS", price: 0 },
    ]);

    const catalog = fromCollection("catalog", ext.collection);
    const filter = localSingleton("filter", { category: "db" });

    const filteredCatalogView = defineView({
      name: "filteredCatalog",
      tables: { catalog, filter },
      query: (q, t) =>
        q
          .from({ catalog: t.catalog })
          .innerJoin({ filter: t.filter }, ({ catalog: c, filter: f }) => eq(c.category, f.category))
          .select(({ catalog: c }) => ({
            id: c.id,
            name: c.name,
            price: c.price,
          }))
          .orderBy(({ catalog: c }) => c.id),
    });

    const labeledCatalog = defineDerivedView({
      name: "labeledCatalog",
      from: filteredCatalogView,
      map: (row) => ({ ...row, label: `${row.name} ($${row.price})` }),
    });

    const transport = createInMemoryTransport();
    const client = createClient({
      transport: transport.client,
      views: [filteredCatalogView],
      localTables: [catalog, filter],
    });

    const mounted = client.mount(filteredCatalogView);
    const derived = client.mount(labeledCatalog);
    const stream = client.localStream(catalog);

    expect(mounted.values().map((r) => r.name)).toEqual(["Postgres"]);
    expect(derived.values().map((r) => r.label)).toEqual(["Postgres ($10)"]);
    expect(stream.values()).toHaveLength(2);

    // Live external push (e.g. ElectricSQL shape message / TanStack Query refetch)
    ext.pushExternal([
      { type: "insert", value: { id: "c3", category: "db", name: "PGlite", price: 0 } },
      { type: "update", value: { id: "c1", category: "db", name: "Postgres 17", price: 15 } },
    ]);

    expect(mounted.values().map((r) => r.name)).toEqual(["Postgres 17", "PGlite"]);
    expect(derived.values().map((r) => r.label)).toEqual(["Postgres 17 ($15)", "PGlite ($0)"]);

    // Switching UIVM localSingleton filter updates joined view reactively
    client.singleton(filter).set({ category: "ui" });
    expect(mounted.values().map((r) => r.name)).toEqual(["SolidJS"]);

    // resetSession({ clearLocal: true }) resets UIVM-owned singletons but MUST NOT wipe user-owned external collections!
    await client.resetSession({ clearLocal: true });
    expect(ext.collection.toArray).toHaveLength(3);
    expect(client.singleton(filter).get().category).toBe("db");
    expect(mounted.values().map((r) => r.name)).toEqual(["Postgres 17", "PGlite"]);

    // client.dispose() unsubscribes listeners without destroying the external collection
    mounted.dispose();
    derived.dispose();
    client.dispose();
    expect(ext.wasCleanedUp()).toBe(false);
    expect(ext.collection.toArray).toHaveLength(3);
  });

  it("client: localTable({ collection }) supports writable external collections via client.tx & joins with UIVM server cuts", async () => {
    const extNotes = createWritableExternalCollection<{ id: string; projectId: string; text: string }>(
      "pglite:notes",
      [{ id: "n1", projectId: "p1", text: "Offline note" }],
    );

    const projects = table<ProjectRow>("projects");
    const notes = localTable<{ id: string; projectId: string; text: string }>("notes", {
      collection: extNotes,
    });

    const projectNotesView = defineView({
      name: "projectNotes",
      tables: { projects, notes },
      query: (q, t) =>
        q
          .from({ projects: t.projects })
          .innerJoin({ notes: t.notes }, ({ projects: p, notes: n }) => eq(p.id, n.projectId))
          .select(({ projects: p, notes: n }) => ({
            id: n.id,
            projectName: p.name,
            text: n.text,
          }))
          .orderBy(({ notes: n }) => n.id),
    });

    const transport = createInMemoryTransport();
    const db = createDb({ projects, notes });
    const server = createServer({
      transport: transport.server,
      tables: db,
      views: [projectNotesView],
      initialData: {
        projects: [
          { id: "p1", name: "Core" },
          { id: "p2", name: "Sync" },
        ],
      },
    });
    const client = db.createClient({
      transport: transport.client,
      views: [projectNotesView],
    });

    const mounted = client.mount(projectNotesView);
    await transport.idle();

    expect(mounted.values()).toEqual([
      { id: "n1", projectName: "Core", text: "Offline note" },
    ]);

    // Write via UIVM client.db.notes -> mutates external collection & updates parameterized server cut (`p2`)
    client.db.notes.insert({ id: "n2", projectId: "p2", text: "Second note" });
    expect(extNotes.toArray).toHaveLength(2);
    await transport.idle();
    expect(mounted.values()).toEqual([
      { id: "n1", projectName: "Core", text: "Offline note" },
      { id: "n2", projectName: "Sync", text: "Second note" },
    ]);

    // Server update on `projects` updates the joined view reactively too
    server.update(projects, "p2", { id: "p2", name: "Sync Engine" });
    await transport.idle();
    expect(mounted.values()[1]).toEqual({
      id: "n2",
      projectName: "Sync Engine",
      text: "Second note",
    });

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("server: ServerConfig.collections streams external collection changes through joins, aggregates, RLS scope, and SSR dehydrateCut", async () => {
    const electricIssues = createExternalSyncedCollection<IssueRow>("electric:server-issues", [
      { id: "i1", projectId: "p1", title: "Initial from Postgres", tenant: "acme" },
      { id: "i2", projectId: "p1", title: "Hidden tenant issue", tenant: "other" },
    ]);

    const projects = table<ProjectRow>("projects");
    const issues = table<IssueRow>("issues", {
      scope: ({ session }) => {
        const tenant = (session as { tenant?: string } | undefined)?.tenant;
        return (row) => !tenant || row.tenant === tenant;
      },
    });

    const issuesWithProjectView = defineView({
      name: "issuesWithProject",
      tables: { issues, projects },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ projects: t.projects }, ({ issues: i, projects: p }) => eq(i.projectId, p.id))
          .select(({ issues: i, projects: p }) => ({
            id: i.id,
            title: i.title,
            projectName: p.name,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const countsByProjectView = defineView({
      name: "countsByProject",
      tables: { issues },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .groupBy(({ issues: i }) => i.projectId)
          .select(({ issues: i }) => ({
            projectId: i.projectId,
            total: count(i.id),
          })),
    });

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      tables: [projects, issues],
      collections: { issues: electricIssues.collection },
      views: [issuesWithProjectView, countsByProjectView],
      initialData: {
        projects: [
          { id: "p1", name: "Core" },
          { id: "p2", name: "Sync" },
        ],
      },
      session: { tenant: "acme" },
    });

    // SSR dehydrateCut reads directly from the external server collection (respecting RLS scope!)
    const snap = dehydrateCut(server, issuesWithProjectView, undefined, {
      session: { tenant: "acme" },
    });
    expect(snap.tables.issues?.map((r: any) => r.id)).toEqual(["i1"]);

    const client = createClient({
      transport: transport.client,
      views: [issuesWithProjectView, countsByProjectView],
    });
    const mIssues = client.mount(issuesWithProjectView);
    const mCounts = client.mount(countsByProjectView);
    await transport.idle();

    expect(mIssues.values()).toEqual([
      { id: "i1", title: "Initial from Postgres", projectName: "Core" },
    ]);
    expect(mCounts.values()).toEqual([{ projectId: "p1", total: 1 }]);

    // External Postgres WAL / ElectricSQL Shape pushes a batch directly into the server collection!
    electricIssues.pushExternal([
      { type: "insert", value: { id: "i3", projectId: "p2", title: "From background worker", tenant: "acme" } },
      { type: "insert", value: { id: "i4", projectId: "p2", title: "Other tenant secret", tenant: "other" } },
      { type: "update", value: { id: "i1", projectId: "p1", title: "Updated in psql", tenant: "acme" } },
    ]);
    await transport.idle();

    expect(mIssues.values()).toEqual([
      { id: "i1", title: "Updated in psql", projectName: "Core" },
      { id: "i3", title: "From background worker", projectName: "Sync" },
    ]);
    // Server-side groupBy aggregate pushdown updated incrementally too (respecting RLS!)
    expect(
      [...mCounts.values()].sort((a, b) => a.projectId.localeCompare(b.projectId)),
    ).toEqual([
      { projectId: "p1", total: 1 },
      { projectId: "p2", total: 1 },
    ]);

    // Deleting externally propagates through all cuts
    electricIssues.pushExternal([{ type: "delete", key: "i3" }]);
    await transport.idle();
    expect(mIssues.values()).toEqual([
      { id: "i1", title: "Updated in psql", projectName: "Core" },
    ]);

    // server.close() unsubscribes WITHOUT destroying the user-owned external collection
    mIssues.dispose();
    mCounts.dispose();
    client.dispose();
    server.close();
    expect(electricIssues.wasCleanedUp()).toBe(false);
    expect(electricIssues.collection.toArray.length).toBeGreaterThan(0);
  });

  it("server: writable external collection supports bidirectional client/server mutations without duplicate broadcasts", async () => {
    const writableIssues = createWritableExternalCollection<IssueRow>("server:writable-issues", [
      { id: "i1", projectId: "p1", title: "Seed", tenant: "acme" },
    ]);

    const issues = table<IssueRow>("issues");
    const allIssuesView = defineView({
      name: "allIssues",
      tables: { issues },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues: i }) => ({ id: i.id, title: i.title }))
          .orderBy(({ issues: i }) => i.id),
    });

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      collections: { issues: writableIssues },
      views: [allIssuesView],
    });
    const client = createClient({
      transport: transport.client,
      views: [allIssuesView],
    });

    const mounted = client.mount(allIssuesView);
    await transport.idle();
    expect(mounted.values()).toEqual([{ id: "i1", title: "Seed" }]);

    const lsnBefore = server.stats().lsn;
    const tx = client.tx.insert(issues, {
      id: "i2",
      projectId: "p1",
      title: "Client optimistic insert",
      tenant: "acme",
    });
    await tx.settled;
    await transport.idle();

    expect(writableIssues.get("i2")?.title).toBe("Client optimistic insert");
    expect(mounted.values().map((r) => r.id)).toEqual(["i1", "i2"]);
    // Echo suppression: LSN incremented exactly once for the client mutation!
    expect(server.stats().lsn).toBe(lsnBefore + 1n);

    // Direct external write on writableIssues still broadcasts cleanly
    writableIssues.update("i2", (d) => {
      d.title = "Updated externally";
    });
    await transport.idle();
    expect(mounted.value("i2")?.title).toBe("Updated externally");

    mounted.dispose();
    client.dispose();
    server.close();
  });
});
