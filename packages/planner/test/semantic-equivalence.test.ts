import { describe, expect, it } from "vitest";
import { AsyncResult, stringifyDeltaFrame } from "@doeixd/uivm-core";
import {
  BasicIndex,
  createLiveQueryCollection,
  type Collection,
} from "@tanstack/db";
import {
  cleanRow,
  count,
  createClient,
  createInMemoryTransport,
  createLocalCollection,
  createServer,
  dehydrateCut,
  defineView,
  eq,
  gt,
  hydrateClient,
  include,
  localSingleton,
  safeCleanupCollection,
  table,
  type Params,
  type Table,
  type ViewDef,
} from "../src/index.js";

/**
 * Normalize a row (either from a direct local TanStack DB live query OR from a
 * distributed `@doeixd/uivm` MountedView) into a plain JSON-comparable value,
 * expanding nested `Collection`s and `LiveStream`s recursively.
 */
function normalizeRow(raw: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw).sort()) {
    if (key.startsWith("$")) continue;
    const val = raw[key];
    if (val && typeof val === "object") {
      if (typeof val.keys === "function" && typeof val.get === "function" && typeof val.subscribe === "function") {
        // LiveStream
        const children: unknown[] = [];
        for (const ck of val.keys()) {
          const ce = val.get(ck);
          if (ce && AsyncResult.isSuccess(ce)) {
            children.push(normalizeRow(ce.value as Record<string, any>));
          }
        }
        out[key] = children;
        continue;
      }
      if (typeof val.subscribeChanges === "function" && Array.isArray(val.toArray)) {
        // TanStack DB child Collection from include()
        out[key] = (val.toArray as Record<string, any>[]).map((r) => normalizeRow(cleanRow(r)));
        continue;
      }
    }
    out[key] = val;
  }
  return out;
}

function multisetSort(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return [...rows].sort((a, b) => {
    const sa = JSON.stringify(a);
    const sb = JSON.stringify(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
}

interface OracleHarness {
  readonly server: ReturnType<typeof createServer>;
  readonly client: ReturnType<typeof createClient>;
  readonly mounted: ReturnType<ReturnType<typeof createClient>["mount"]>;
  readonly wireFrames: string[];
  oracleRows(): Record<string, unknown>[];
  distributedRows(): Record<string, unknown>[];
  assertEquivalent(label?: string): void;
  insertServer(tbl: Table<any, "server">, row: Record<string, unknown>): Promise<void>;
  updateServer(tbl: Table<any, "server">, key: string, row: Record<string, unknown>): Promise<void>;
  deleteServer(tbl: Table<any, "server">, key: string): Promise<void>;
  updateLocal(tbl: Table<any, "local">, key: string, fn: (row: any) => any): Promise<void>;
  assertDehydrateEquivalent(params?: Params): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Differential semantic-equivalence harness:
 * Executes the EXACT same `view.query` simultaneously against:
 *   1. A direct local TanStack DB live query over the COMPLETE dataset (ground truth), and
 *   2. The distributed `createServer` + cut-line planner + `createClient` runtime.
 * Asserts bit-for-bit identical output rows, row multiplicity, ordering, and nested includes.
 */
async function createDifferentialOracle(options: {
  readonly view: ViewDef<any, any>;
  readonly serverTables: readonly Table<any, "server">[];
  readonly localTables?: readonly Table<any, "local">[];
  readonly initialServerData: Record<string, readonly Record<string, unknown>[]>;
  readonly initialLocalData?: Record<string, readonly Record<string, unknown>[]>;
  readonly ordered?: boolean;
}): Promise<OracleHarness> {
  const ordered = options.ordered ?? true;
  const localTables = options.localTables ?? [];

  // 1. Direct local oracle (all tables live locally in complete form)
  const oracleColls = new Map<string, Collection<any, string>>();
  const oracleBound: Record<string, Collection<any, string>> = {};
  const tableKeyToName = new Map<string, string>();
  for (const [aliasKey, tDef] of Object.entries(options.view.tables)) {
    const meta = (tDef as any).__ivmTable;
    tableKeyToName.set(aliasKey, meta.name);
    let coll = oracleColls.get(meta.name);
    if (!coll) {
      const seed =
        meta.kind === "local"
          ? (options.initialLocalData?.[meta.name] ??
            ((tDef as any).__ivmSingleton
              ? [{ ...(tDef as any).__ivmSingleton.initial, [meta.keyColumn]: (tDef as any).__ivmSingleton.key }]
              : []))
          : (options.initialServerData[meta.name] ?? []);
      coll = createLocalCollection(meta, seed, `oracle:${options.view.name}:${meta.name}:${Math.random().toString(36).slice(2, 7)}`);
      oracleColls.set(meta.name, coll);
    }
    oracleBound[aliasKey] = coll;
  }

  const oracleLive = createLiveQueryCollection({
    id: `oracle:live:${options.view.name}:${Math.random().toString(36).slice(2, 7)}`,
    query: (q: any) => (options.view.query as any)(q, oracleBound),
    autoIndex: "eager",
    defaultIndexType: BasicIndex,
  } as any) as unknown as Collection<any, string> & { startSyncImmediate(): void };
  oracleLive.startSyncImmediate();

  // 2. Distributed server + client
  const wireFrames: string[] = [];
  const transport = createInMemoryTransport();
  const origSend = transport.server.send.bind(transport.server);
  transport.server.send = (msg: any) => {
    if (msg?.type === "frame") wireFrames.push(stringifyDeltaFrame(msg.frame));
    return origSend(msg);
  };

  const server = createServer({
    transport: transport.server,
    views: [options.view],
    tables: options.serverTables,
    initialData: options.initialServerData,
  });

  const client = createClient({
    transport: transport.client,
    views: [options.view],
    localTables,
    localData: options.initialLocalData,
  });

  const mounted = client.mount(options.view);
  await transport.idle();

  const oracleRows = () =>
    (oracleLive.toArray as Record<string, any>[]).map((r) => normalizeRow(cleanRow(r)));

  const distributedRows = () => {
    const out: Record<string, unknown>[] = [];
    for (const key of mounted.rows.keys()) {
      const entry = mounted.rows.get(key);
      if (entry && AsyncResult.isSuccess(entry)) {
        out.push(normalizeRow(entry.value as Record<string, any>));
      }
    }
    return out;
  };

  const assertEquivalent = (label = "state") => {
    const expected = oracleRows();
    const actual = distributedRows();
    expect(mounted.count.get(), `[${label}] count`).toBe(expected.length);
    if (ordered) {
      expect(actual, `[${label}] ordered rows`).toEqual(expected);
    } else {
      expect(multisetSort(actual), `[${label}] unordered rows`).toEqual(multisetSort(expected));
    }
  };

  return {
    server,
    client,
    mounted,
    wireFrames,
    oracleRows,
    distributedRows,
    assertEquivalent,
    async insertServer(tbl, row) {
      const meta = (tbl as any).__ivmTable;
      oracleColls.get(meta.name)!.insert(cleanRow(row) as any);
      server.insert(tbl, row);
      await transport.idle();
    },
    async updateServer(tbl, key, row) {
      const meta = (tbl as any).__ivmTable;
      oracleColls.get(meta.name)!.update(key, (draft: any) => {
        for (const k of Object.keys(draft)) if (!k.startsWith("$") && !(k in row)) delete draft[k];
        Object.assign(draft, cleanRow(row));
      });
      server.update(tbl, key, row);
      await transport.idle();
    },
    async deleteServer(tbl, key) {
      const meta = (tbl as any).__ivmTable;
      oracleColls.get(meta.name)!.delete(key);
      server.delete(tbl, key);
      await transport.idle();
    },
    async updateLocal(tbl, key, fn) {
      const meta = (tbl as any).__ivmTable;
      oracleColls.get(meta.name)!.update(key, (draft: any) => {
        const next = fn(cleanRow({ ...draft }));
        for (const k of Object.keys(draft)) if (!k.startsWith("$") && !(k in next)) delete draft[k];
        Object.assign(draft, cleanRow(next));
      });
      client.tx.update(tbl, key, fn);
      await transport.idle();
    },
    async assertDehydrateEquivalent(params?: Params) {
      const effectiveParams = params ?? mounted.params();
      const snap = dehydrateCut(server, options.view, effectiveParams);
      const t2 = createInMemoryTransport();
      const c2 = createClient({
        transport: t2.client,
        views: [options.view],
        localTables,
        localData: Object.fromEntries(
          localTables.map((lt) => {
            const name = (lt as any).__ivmTable.name;
            return [name, (oracleColls.get(name)?.toArray ?? []).map((r) => cleanRow(r as any))];
          }),
        ),
      });
      hydrateClient(c2, snap);
      const m2 = c2.mount(options.view);
      const actualHydrated: Record<string, unknown>[] = [];
      for (const key of m2.rows.keys()) {
        const e = m2.rows.get(key);
        if (e && AsyncResult.isSuccess(e)) actualHydrated.push(normalizeRow(e.value as any));
      }
      const expected = oracleRows();
      if (ordered) {
        expect(actualHydrated, "dehydrateCut SSR hydrated rows").toEqual(expected);
      } else {
        expect(multisetSort(actualHydrated), "dehydrateCut SSR hydrated rows").toEqual(
          multisetSort(expected),
        );
      }
      m2.dispose();
      c2.dispose();
    },
    async dispose() {
      mounted.dispose();
      client.dispose();
      server.close();
      await transport.idle();
      safeCleanupCollection(oracleLive as any);
      for (const coll of oracleColls.values()) safeCleanupCollection(coll as any);
    },
  };
}

// ---------------------------------------------------------------------------
// Test tables
// ---------------------------------------------------------------------------

interface Org {
  id: string;
  name: string;
  tier: "free" | "pro";
}
interface Project {
  id: string;
  orgId: string;
  name: string;
  active: boolean;
}
interface Todo {
  id: string;
  projectId: string;
  title: string;
  rank: number;
  done: boolean;
  hugeBlob?: string;
}
interface Tag {
  id: string;
  todoId: string;
  label: string;
}
interface OrgMember {
  id: string;
  orgId: string;
  handle: string;
}

describe("Differential semantic equivalence: distributed cuts vs. local complete-data oracle", () => {
  it("Top-K + server innerJoin + joined-table WHERE never starves results (Bug #1a)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const projects = table<Project>("projects", { key: "id" });

    const topActiveTodos = defineView({
      name: "topActiveTodos",
      tables: { todos, projects },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ projects: t.projects }, ({ todos: x, projects: p }) => eq(x.projectId, p.id))
          .where(({ projects: p }) => eq(p.active, true))
          .select(({ todos: x, projects: p }) => ({
            id: x.id,
            title: x.title,
            rank: x.rank,
            projectName: p.name,
          }))
          .orderBy(({ todos: x }) => x.rank)
          .limit(2),
    });

    // Server MUST NOT push limit(2) onto raw root before innerJoin + joined WHERE!
    expect(topActiveTodos.plan.server.limit).toBeUndefined();

    const oracle = await createDifferentialOracle({
      view: topActiveTodos,
      serverTables: [todos, projects],
      initialServerData: {
        projects: [
          { id: "p_arch", orgId: "o1", name: "Archived", active: false },
          { id: "p_live", orgId: "o1", name: "Live", active: true },
        ],
        todos: [
          // Lowest ranks belong to archived project or orphan project!
          { id: "t1", projectId: "p_arch", title: "Arch 1", rank: 1, done: false },
          { id: "t2", projectId: "p_missing", title: "Orphan 2", rank: 2, done: false },
          { id: "t3", projectId: "p_live", title: "Live 3", rank: 3, done: false },
          { id: "t4", projectId: "p_live", title: "Live 4", rank: 4, done: false },
          { id: "t5", projectId: "p_live", title: "Live 5", rank: 5, done: false },
        ],
      },
    });

    oracle.assertEquivalent("initial");
    expect(oracle.distributedRows().map((r) => r.id)).toEqual(["t3", "t4"]);

    // Reactivating p_arch brings t1 into the top-2!
    await oracle.updateServer(projects, "p_arch", {
      id: "p_arch",
      orgId: "o1",
      name: "Reactivated",
      active: true,
    });
    oracle.assertEquivalent("after project reactivated");
    expect(oracle.distributedRows().map((r) => r.id)).toEqual(["t1", "t3"]);

    // Deleting t1 shifts t4 back into top-2!
    await oracle.deleteServer(todos, "t1");
    oracle.assertEquivalent("after delete t1");
    await oracle.assertDehydrateEquivalent();
    await oracle.dispose();
  });

  it("Top-K + 1-to-many leftJoin + limit caps final joined rows accurately (Bug #1b)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const tags = table<Tag>("tags", { key: "id" });

    const topTagged = defineView({
      name: "topTagged",
      tables: { todos, tags },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .leftJoin({ tags: t.tags }, ({ todos: x, tags: g }) => eq(x.id, g.todoId))
          .select(({ todos: x, tags: g }) => ({
            id: x.id,
            rank: x.rank,
            tagId: g?.id ?? null,
            label: g?.label ?? null,
          }))
          .orderBy(({ todos: x }) => x.rank)
          .limit(2),
    });

    const oracle = await createDifferentialOracle({
      view: topTagged,
      serverTables: [todos, tags],
      initialServerData: {
        todos: [
          { id: "t1", projectId: "p1", title: "One", rank: 1, done: false },
          { id: "t2", projectId: "p1", title: "Two", rank: 2, done: false },
        ],
        tags: [
          { id: "g1", todoId: "t1", label: "bug" },
          { id: "g2", todoId: "t1", label: "urgent" },
          { id: "g3", todoId: "t1", label: "p0" },
        ],
      },
      ordered: false, // ties on rank=1 can order differently between tags
    });

    // Final output MUST be capped at 2 rows even though t1 joins 3 tags!
    expect(oracle.mounted.count.get()).toBe(2);
    expect(oracle.oracleRows().length).toBe(2);

    await oracle.dispose();
  });

  it("Top-K + offset, fn.where, local join + gt WHERE, and groupBy + limit all match local oracle (Bug #1c)", async () => {
    const todos = table<Todo>("todos", { key: "id" });

    // 1. limit + offset
    const pagedOffset = defineView({
      name: "pagedOffset",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .select(({ todos: x }) => ({ id: x.id, rank: x.rank, title: x.title }))
          .orderBy(({ todos: x }) => x.rank)
          .limit(2)
          .offset(2),
    });

    const initialTodos: Todo[] = [10, 20, 30, 40, 50].map((rank, i) => ({
      id: `t${i + 1}`,
      projectId: "p1",
      title: `Task ${rank}`,
      rank,
      done: false,
    }));

    const o1 = await createDifferentialOracle({
      view: pagedOffset,
      serverTables: [todos],
      initialServerData: { todos: initialTodos },
    });
    o1.assertEquivalent("offset initial");
    expect(o1.distributedRows().map((r) => r.id)).toEqual(["t3", "t4"]);

    await o1.insertServer(todos, { id: "t0", projectId: "p1", title: "Task 5", rank: 5, done: false });
    o1.assertEquivalent("offset after insert before window");
    expect(o1.distributedRows().map((r) => r.id)).toEqual(["t2", "t3"]);
    await o1.assertDehydrateEquivalent();
    await o1.dispose();

    // 2. fn.where + limit
    const fnFilteredTop = defineView({
      name: "fnFilteredTop",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .fn.where((row) => row.todos.title.endsWith("0") && row.todos.rank >= 30)
          .select(({ todos: x }) => ({ id: x.id, rank: x.rank }))
          .orderBy(({ todos: x }) => x.rank)
          .limit(2),
    });
    expect(fnFilteredTop.plan.server.limit).toBeUndefined();

    const o2 = await createDifferentialOracle({
      view: fnFilteredTop,
      serverTables: [todos],
      initialServerData: { todos: initialTodos },
    });
    o2.assertEquivalent("fn.where + limit");
    expect(o2.distributedRows().map((r) => r.id)).toEqual(["t3", "t4"]);
    await o2.dispose();

    // 3. local join + unpushed gt() WHERE + limit
    const filterProj = localSingleton("filterProj", { projectId: "p1", minRank: 20 });
    const filteredLocalTop = defineView({
      name: "filteredLocalTop",
      tables: { todos, filterProj },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ filterProj: t.filterProj }, ({ todos: x, filterProj: f }) =>
            eq(x.projectId, f.projectId),
          )
          .where(({ todos: x, filterProj: f }) => gt(x.rank, f.minRank))
          .select(({ todos: x }) => ({ id: x.id, rank: x.rank }))
          .orderBy(({ todos: x }) => x.rank)
          .limit(2),
    });
    expect(filteredLocalTop.plan.server.limit).toBeUndefined();

    const o3 = await createDifferentialOracle({
      view: filteredLocalTop,
      serverTables: [todos],
      localTables: [filterProj],
      initialServerData: { todos: initialTodos },
    });
    o3.assertEquivalent("local join + gt WHERE initial");
    expect(o3.distributedRows().map((r) => r.id)).toEqual(["t3", "t4"]);

    await o3.updateLocal(filterProj, "singleton", () => ({
      id: "singleton",
      projectId: "p1",
      minRank: 35,
    }));
    o3.assertEquivalent("local join + gt WHERE after minRank=35");
    expect(o3.distributedRows().map((r) => r.id)).toEqual(["t4", "t5"]);
    await o3.dispose();

    // 4. groupBy + count + limit must NEVER push limit onto raw root rows!
    const topGroups = defineView({
      name: "topGroups",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .groupBy(({ todos: x }) => x.projectId)
          .select(({ todos: x }) => ({ projectId: x.projectId, total: count(x.id) }))
          .orderBy(({ todos: x }) => x.projectId)
          .limit(2),
    });
    expect(topGroups.plan.server.limit).toBeUndefined();

    const o4 = await createDifferentialOracle({
      view: topGroups,
      serverTables: [todos],
      initialServerData: {
        todos: [
          { id: "a1", projectId: "p1", title: "1", rank: 1, done: false },
          { id: "a2", projectId: "p1", title: "2", rank: 2, done: false },
          { id: "a3", projectId: "p1", title: "3", rank: 3, done: false },
          { id: "b1", projectId: "p2", title: "4", rank: 4, done: false },
          { id: "c1", projectId: "p3", title: "5", rank: 5, done: false },
        ],
      },
    });
    o4.assertEquivalent("groupBy + limit");
    expect(o4.distributedRows()).toEqual([
      { projectId: "p1", total: 3 },
      { projectId: "p2", total: 1 },
    ]);
    await o4.dispose();
  });

  it("Chained 3-table joins (A -> B -> C) and include() correlated on joined alias B match local oracle (Bug #2)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const projects = table<Project>("projects", { key: "id" });
    const orgs = table<Org>("orgs", { key: "id" });
    const members = table<OrgMember>("members", { key: "id" });

    const chainedView = defineView({
      name: "chainedTodosProjectsOrgs",
      tables: { todos, projects, orgs, members },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ projects: t.projects }, ({ todos: x, projects: p }) => eq(x.projectId, p.id))
          .innerJoin({ orgs: t.orgs }, ({ projects: p, orgs: o }) => eq(p.orgId, o.id))
          .where(({ orgs: o }) => eq(o.tier, "pro"))
          .select(({ todos: x, projects: p, orgs: o }) => ({
            id: x.id,
            title: x.title,
            project: p.name,
            org: o.name,
            // Correlated on joined alias `projects.orgId` (NOT root `todos`!)
            orgMembers: include(
              q
                .from({ members: t.members })
                .where(({ members: m }) => eq(m.orgId, p.orgId))
                .select(({ members: m }) => ({ id: m.id, handle: m.handle }))
                .orderBy(({ members: m }) => m.id),
            ),
          }))
          .orderBy(({ todos: x }) => x.id),
    });

    const oracle = await createDifferentialOracle({
      view: chainedView,
      serverTables: [todos, projects, orgs, members],
      initialServerData: {
        orgs: [
          { id: "o1", name: "Acme", tier: "pro" },
          { id: "o2", name: "Hobby", tier: "free" },
        ],
        projects: [
          { id: "p1", orgId: "o1", name: "Core", active: true },
          { id: "p2", orgId: "o2", name: "Side", active: true },
        ],
        todos: [
          { id: "t1", projectId: "p1", title: "Ship IVM", rank: 1, done: false },
          { id: "t2", projectId: "p2", title: "Free task", rank: 2, done: false },
        ],
        members: [
          { id: "m1", orgId: "o1", handle: "@ada" },
          { id: "m2", orgId: "o1", handle: "@grace" },
          { id: "m3", orgId: "o2", handle: "@linus" },
        ],
      },
    });

    oracle.assertEquivalent("initial 3-table chain + joined include");
    expect(oracle.distributedRows()).toEqual([
      {
        id: "t1",
        org: "Acme",
        orgMembers: [
          { handle: "@ada", id: "m1" },
          { handle: "@grace", id: "m2" },
        ],
        project: "Core",
        title: "Ship IVM",
      },
    ]);

    // Upgrading o2 to "pro" dynamically admits t2 + its org + its orgMembers!
    await oracle.updateServer(orgs, "o2", { id: "o2", name: "Hobby Pro", tier: "pro" });
    oracle.assertEquivalent("after upgrading o2 to pro");
    expect(oracle.distributedRows().map((r) => r.id)).toEqual(["t1", "t2"]);

    // Adding a member to o1 streams into t1's nested include
    await oracle.insertServer(members, { id: "m4", orgId: "o1", handle: "@barbara" });
    oracle.assertEquivalent("after adding org member");

    // Re-parenting p1 from o1 to o2 swaps org + orgMembers live!
    await oracle.updateServer(projects, "p1", { id: "p1", orgId: "o2", name: "Core Moved", active: true });
    oracle.assertEquivalent("after moving project between orgs");

    await oracle.assertDehydrateEquivalent();
    await oracle.dispose();
  });

  it("Preserves all distinct rows on 1-to-many joins and multi-column groupBy without root-key collisions (Bug #3)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const tags = table<Tag>("tags", { key: "id" });

    // 1. 1-to-many join where 3 result rows share root key `id: "t1"`
    const todoTags = defineView({
      name: "todoTags1ToMany",
      tables: { todos, tags },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ tags: t.tags }, ({ todos: x, tags: g }) => eq(x.id, g.todoId))
          .select(({ todos: x, tags: g }) => ({
            id: x.id,
            tagId: g.id,
            title: x.title,
            label: g.label,
          }))
          .orderBy(({ tags: g }) => g.id),
    });

    const oracle = await createDifferentialOracle({
      view: todoTags,
      serverTables: [todos, tags],
      initialServerData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Ship", rank: 1, done: false },
          { id: "t2", projectId: "p1", title: "Test", rank: 2, done: false },
        ],
        tags: [
          { id: "g1", todoId: "t1", label: "bug" },
          { id: "g2", todoId: "t1", label: "urgent" },
          { id: "g3", todoId: "t1", label: "backend" },
          { id: "g4", todoId: "t2", label: "docs" },
        ],
      },
    });

    oracle.assertEquivalent("1-to-many initial (all 4 rows distinct)");
    expect(oracle.mounted.count.get()).toBe(4);

    // Deleting g1 MUST NOT clobber g2 or g3!
    await oracle.deleteServer(tags, "g1");
    oracle.assertEquivalent("1-to-many after deleting g1");
    expect(oracle.mounted.count.get()).toBe(3);

    // Updating root todo t1 updates BOTH surviving joined rows (g2 & g3)
    await oracle.updateServer(todos, "t1", {
      id: "t1",
      projectId: "p1",
      title: "Shipped!",
      rank: 1,
      done: true,
    });
    oracle.assertEquivalent("1-to-many after updating root t1");

    // Optimistic patch on root t1 marks BOTH colliding rows waiting -> settled!
    const tx = oracle.client.tx.patch(todos, "t1", { title: "Optimistic!" });
    const t1Entries = oracle.mounted.rows
      .keys()
      .map((k) => oracle.mounted.rows.get(k)!)
      .filter((e) => AsyncResult.isSuccess(e) && (e.value as any).id === "t1");
    expect(t1Entries.length).toBe(2);
    expect(t1Entries.every((e) => AsyncResult.isSuccess(e) && e.waiting && (e.value as any).title === "Optimistic!")).toBe(true);
    await tx.settled;
    await oracle.dispose();

    // 2. Multi-column groupBy where groups share the first key column (`projectId: "p1"`)
    const groupedMulti = defineView({
      name: "groupedMultiCol",
      tables: { todos },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .groupBy(({ todos: x }) => [x.projectId, x.done])
          .select(({ todos: x }) => ({
            projectId: x.projectId,
            done: x.done,
            total: count(x.id),
          })),
    });

    const oGroup = await createDifferentialOracle({
      view: groupedMulti,
      serverTables: [todos],
      initialServerData: {
        todos: [
          { id: "t1", projectId: "p1", title: "A", rank: 1, done: false },
          { id: "t2", projectId: "p1", title: "B", rank: 2, done: false },
          { id: "t3", projectId: "p1", title: "C", rank: 3, done: true },
          { id: "t4", projectId: "p2", title: "D", rank: 4, done: true },
        ],
      },
      ordered: false,
    });
    oGroup.assertEquivalent("multi-column groupBy initial");
    expect(oGroup.mounted.count.get()).toBe(3);

    await oGroup.updateServer(todos, "t1", {
      id: "t1",
      projectId: "p1",
      title: "A",
      rank: 1,
      done: true,
    });
    oGroup.assertEquivalent("multi-column groupBy after moving row between groups");
    await oGroup.dispose();
  });

  it("wireProjection: 'minimal' strips unreferenced columns from wire frames while preserving exact query semantics (#7)", async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const hugeBlob = "X".repeat(4096);

    const compactView = defineView({
      name: "compactMinimalWire",
      tables: { todos },
      wireProjection: "minimal",
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .where(({ todos: x }) => eq(x.done, false))
          .select(({ todos: x }) => ({ id: x.id, title: x.title }))
          .orderBy(({ todos: x }) => x.id),
    });

    const oracle = await createDifferentialOracle({
      view: compactView,
      serverTables: [todos],
      initialServerData: {
        todos: [
          { id: "t1", projectId: "p1", title: "Alpha", rank: 1, done: false, hugeBlob },
          { id: "t2", projectId: "p1", title: "Beta", rank: 2, done: true, hugeBlob },
        ],
      },
    });

    oracle.assertEquivalent("minimal wire initial");
    expect(oracle.wireFrames.some((f) => f.includes("XXXX"))).toBe(false);

    // Updating ONLY the unreferenced `hugeBlob` produces 0 redundant wire frames!
    const framesBefore = oracle.wireFrames.length;
    await oracle.updateServer(todos, "t1", {
      id: "t1",
      projectId: "p1",
      title: "Alpha",
      rank: 1,
      done: false,
      hugeBlob: "Y".repeat(4096),
    });
    expect(oracle.wireFrames.length).toBe(framesBefore);
    oracle.assertEquivalent("minimal wire after unprojected column edit");

    await oracle.assertDehydrateEquivalent();
    await oracle.dispose();
  });

  it(
    "Randomized differential fuzzing: 60 mixed mutations stay 100% equivalent to local oracle",
    async () => {
    const todos = table<Todo>("todos", { key: "id" });
    const projects = table<Project>("projects", { key: "id" });
    const route = localSingleton("route", { projectId: "p1", minRank: 0 });

    const fuzzView = defineView({
      name: "fuzzCombined",
      tables: { todos, projects, route },
      query: (q, t) =>
        q
          .from({ todos: t.todos })
          .innerJoin({ projects: t.projects }, ({ todos: x, projects: p }) => eq(x.projectId, p.id))
          .innerJoin({ route: t.route }, ({ todos: x, route: r }) => eq(x.projectId, r.projectId))
          .where(({ projects: p, todos: x, route: r }) =>
            eq(p.active, true) && gt(x.rank, r.minRank) ? gt(x.rank, r.minRank) : gt(x.rank, r.minRank),
          )
          .where(({ projects: p }) => eq(p.active, true))
          .select(({ todos: x, projects: p }) => ({
            id: x.id,
            rank: x.rank,
            title: x.title,
            done: x.done,
            projectName: p.name,
          }))
          .orderBy(({ todos: x }) => x.rank)
          .limit(4),
    });

    // Deterministic LCG PRNG so CI is 100% reproducible
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

    const projectIds = ["p1", "p2", "p3"] as const;
    const liveProjects = new Map<string, Project>(
      projectIds.map((id, i) => [id, { id, orgId: "o1", name: `Proj ${id}`, active: i !== 2 }]),
    );
    const liveTodos = new Map<string, Todo>();
    let nextId = 1;
    for (let i = 0; i < 12; i++) {
      const id = `t${nextId++}`;
      liveTodos.set(id, {
        id,
        projectId: pick(projectIds),
        title: `Init ${id}`,
        rank: Math.floor(rand() * 100),
        done: rand() > 0.5,
      });
    }

    const oracle = await createDifferentialOracle({
      view: fuzzView,
      serverTables: [todos, projects],
      localTables: [route],
      initialServerData: {
        projects: [...liveProjects.values()],
        todos: [...liveTodos.values()],
      },
    });
    oracle.assertEquivalent("fuzz init");

    for (let step = 0; step < 60; step++) {
      const roll = rand();
      if (roll < 0.28 || liveTodos.size === 0) {
        const id = `t${nextId++}`;
        const row: Todo = {
          id,
          projectId: pick(projectIds),
          title: `Step ${step}`,
          rank: Math.floor(rand() * 100),
          done: rand() > 0.5,
        };
        liveTodos.set(id, row);
        await oracle.insertServer(todos, row);
      } else if (roll < 0.58) {
        const id = pick([...liveTodos.keys()]);
        const cur = liveTodos.get(id)!;
        const next: Todo = {
          ...cur,
          projectId: rand() < 0.35 ? pick(projectIds) : cur.projectId,
          rank: rand() < 0.5 ? Math.floor(rand() * 100) : cur.rank,
          done: !cur.done,
          title: `Upd ${step}`,
        };
        liveTodos.set(id, next);
        await oracle.updateServer(todos, id, next);
      } else if (roll < 0.72) {
        const id = pick([...liveTodos.keys()]);
        liveTodos.delete(id);
        await oracle.deleteServer(todos, id);
      } else if (roll < 0.86) {
        const pid = pick(projectIds);
        const cur = liveProjects.get(pid)!;
        const next: Project = { ...cur, active: !cur.active, name: `Proj ${pid}@${step}` };
        liveProjects.set(pid, next);
        await oracle.updateServer(projects, pid, next);
      } else {
        const nextProj = pick(projectIds);
        const nextMin = Math.floor(rand() * 40);
        await oracle.updateLocal(route, "singleton", () => ({
          id: "singleton",
          projectId: nextProj,
          minRank: nextMin,
        }));
      }
      oracle.assertEquivalent(`fuzz step ${step}`);
    }

    await oracle.assertDehydrateEquivalent();
    await oracle.dispose();
    },
    15_000,
  );
});
