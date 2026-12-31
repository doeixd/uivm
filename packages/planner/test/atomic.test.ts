import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { atomic, defineDb, server, view, createSqlitePersistence, createMemoryHarness, createBroadcastTabTransport } from "../src/index.js";
import { createMultiClientTestApp } from "../src/multi-client-testing.js";

type Counter = { id: string; count: number; version: number; cost: number };
const db = defineDb({
  counters: server<Counter>({ key: "id", versionColumn: "version", authorize: ({ key }) => key !== "denied" })
    .withAtomic({ count: atomic.integer({ min: 0, max: 1000, maxStep: 10 }) }),
});
const { counters } = db.tables;
const all = view("counterView", {
  from: { counters },
  query: (q, t) => q.from({ c: t.counters }).select(({ c }) => ({ id: c.id, count: c.count, version: c.version })),
});
const initialData = { counters: ["a", "b", "denied"].map(id => ({ id, count: id === "a" ? 5 : 1, version: 1, cost: 10 })) };
const options = { db, views: [all], initialData };
const fixture = () => createMemoryHarness({ tables: db, views: [all], initialData });

describe("atomic integer operations", () => {
  it("commits mixed edits once, preserving unprojected fields and retry identity", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      const tx = h.client.tx.batch(b => {
        b.atomic(counters, "a", { count: atomic.add(2) });
        b.patch(counters, "b", { cost: 20 });
        b.insert(counters, { id: "new", count: 3, cost: 9 });
      });
      await tx.settled;
      if (!tx.retry) throw new Error("Missing retry");
      await tx.retry();
      await h.flush();
      expect(page.rows.value("a")).toMatchObject({ count: 7, version: 2 });
      expect(page.rows.value("b")).toMatchObject({ count: 1, version: 2 });
      expect(page.rows.value("new")).toMatchObject({ count: 3, version: 1 });
      await h.client.tx.batch(b => {
        b.atomic(counters, "a", { count: atomic.add(-1) });
        b.delete(counters, "new");
      }).settled;
      await h.flush();
      expect(page.rows.value("new")).toBeUndefined();
      expect(page.rows.value("a")?.count).toBe(6);
    } finally { await h.dispose(); }
  });

  it("rejects denied, duplicate, overlapping or atomic-only edits without any partial writes", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      for (const key of ["denied", "b", "a", "missing"]) {
        await expect(h.client.tx.batch(b => {
          b.atomic(counters, "a", { count: atomic.add(1) });
          b.insert(counters, { id: "new", count: 3, cost: 9 });
          if (key === "b") b.patch(counters, key, { count: 7 });
          else b.delete(counters, key);
        }).settled).rejects.toThrow();
        await h.flush();
        expect(page.rows.value("a")?.count).toBe(5);
        expect(page.rows.value("new")).toBeUndefined();
      }
    } finally { await h.dispose(); }
  });

  it("keeps a stale mixed write rejected after the other client changes the target", async () => {
    const app = createMultiClientTestApp(options);
    try {
      const a = app.client("a"), b = app.client("b");
      const page = a.client.mount(all);
      b.client.mount(all);
      await app.settle();
      a.network.delayMutations();
      const mixed = a.client.tx.batch(batch => {
        batch.atomic(counters, "a", { count: atomic.add(2) });
        batch.delete(counters, "b");
      });
      expect(page.rows.value("a")?.count).toBe(5);
      expect(page.rows.value("b")?.count).toBe(1);
      await b.db.counters.increment("b", "count");
      await app.settle();
      a.network.releaseMutations();
      await expect(mixed.settled).rejects.toThrow();
      await expect(mixed.retry!().settled).rejects.toThrow();
      await app.settle();
      expect(a.client.inspect().atomicOperations[0]?.state).toBe("rejected");
      expect(page.rows.value("a")?.count).toBe(5);
      expect(page.rows.value("b")?.count).toBe(2);
    } finally { await app.dispose(); }
  });

  it("rebases optimistic increments over concurrent commits and rejects unsupported fields", async () => {
    const app = createMultiClientTestApp(options);
    try {
      const a = app.client("alice"), b = app.client("bob");
      const left = a.client.mount(all), right = b.client.mount(all);
      await app.settle();
      expect(left.rows.value("a")?.count).toBe(5);
      a.network.delayMutations();
      const tx = a.db.counters.increment("a", "count");
      expect(a.client.inspect().atomicOperations[0]).toMatchObject({
        operationId: tx.operationId, state: "pending", retryable: true, affectedRows: 1,
      });
      expect(a.pending.field(counters, "a", "count")).toBe(true);
      expect(a.pending.field(counters, "a", "cost")).toBe(false);
      expect(left.rows.value("a")?.count).toBe(6);
      expect(right.rows.value("a")?.count).toBe(5);
      await b.db.counters.increment("a", "count");
      await app.settle();
      expect(left.rows.value("a")?.count).toBe(7);
      a.network.releaseMutations();
      await tx;
      expect(a.client.inspect().atomicOperations[0]?.state).toBe("applied");
      expect(a.pending.field(counters, "a", "count")).toBe(false);
      await app.settle();
      expect(left.rows.value("a")).toMatchObject({ count: 7, version: 3 });
      expect(right.rows.value("a")?.count).toBe(7);
      await tx.retry();
      expect(a.client.inspect().atomicOperations[0]?.state).toBe("duplicate");
      await app.settle();
      expect(left.rows.value("a")?.count).toBe(7);
      // @ts-expect-error ordinary numeric columns are not atomic
      await expect(a.client.tx.atomic(counters, "a", { cost: atomic.add(2) }).settled).rejects.toThrow();
      // @ts-expect-error version columns are not atomic
      await expect(a.db.counters.increment("a", "version").settled).rejects.toThrow();
      await expect(a.db.counters.increment("a", "count", 11).settled).rejects.toThrow();
      await expect(a.db.counters.increment("denied", "count").settled).rejects.toThrow();
      await expect(a.db.counters.increment("missing", "count").settled).rejects.toThrow();
      expect(a.client.inspect().atomicOperations.at(-1)?.state).toBe("rejected");
      expect(() => a.db.counters.increment("a", "count", -1)).toThrow(/positive/);
      expect(() => a.db.counters.decrement("a", "count", 0)).toThrow(/positive/);
    } finally { await app.dispose(); }
  });

  it("serializes two writers at a lower bound and under contention", async () => {
    const app = createMultiClientTestApp(options);
    try {
      const clients = [app.client("a"), app.client("b")];
      const views = clients.map(c => c.client.mount(all));
      await app.settle();
      const results = await Promise.allSettled(clients.map(c => c.db.counters.decrement("b", "count").settled));
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      await Promise.all(clients.flatMap(c => Array.from({ length: 100 }, () => c.db.counters.increment("a", "count").settled)));
      await app.settle();
      for (const v of views) {
        expect(v.rows.value("a")?.count).toBe(205);
        expect(v.rows.value("b")?.count).toBe(0);
      }
    } finally { await app.dispose(); }
  });

  it("protects atomic-only columns from stale normal writes and validates both sides of a transfer", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      const transfer = (to: string) => h.client.tx.batch(tx => {
        tx.atomic(counters, "a", { count: atomic.add(-2) });
        tx.atomic(counters, to, { count: atomic.add(2) });
      });
      await expect(transfer("denied").settled).rejects.toThrow();
      expect(page.rows.value("a")?.count).toBe(5);
      await transfer("b");
      expect(page.rows.value("a")?.count).toBe(3);
      expect(page.rows.value("b")?.count).toBe(3);
      await expect(h.client.tx.patch(counters, "a", { count: 0 }).settled).rejects.toThrow();
      await expect(h.client.tx.batch(tx => tx.patch(counters, "a", { count: 0 })).settled).rejects.toThrow();
    } finally { await h.dispose(); }
  });

  it("declines unknown peers before sending and never queues an offline increment", async () => {
    const h = fixture();
    try {
      const send = vi.spyOn(h.transport.client, "send");
      await expect(h.client.tx.atomic(counters, "a", { count: atomic.add(1) }).settled).rejects.toThrow(/unsupported/);
      expect(send).not.toHaveBeenCalled();
    } finally { await h.dispose(); }
    const app = createMultiClientTestApp(options);
    try {
      const a = app.client("alice");
      a.client.mount(all);
      await app.settle();
      a.network.disconnect();
      await expect(a.db.counters.increment("a", "count").settled).rejects.toThrow(/offline/);
      expect(a.network.queuedCount()).toBe(0);
    } finally { await app.dispose(); }
  });

  it.each(["ack", "data"])("keeps the optimistic value stable when the %s frame is held", async first => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      const send = h.transport.server.send.bind(h.transport.server);
      const held: Parameters<typeof send>[0][] = [];
      const gate = vi.spyOn(h.transport.server, "send").mockImplementation(message => {
        if (message.type === "frame" && (message.frame.cutId === "@ack") === (first === "ack")) held.push(message);
        else send(message);
      });
      const tx = h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
      expect(page.value("a")?.count).toBe(6);
      await h.flush();
      expect(held).toHaveLength(1);
      expect(page.value("a")?.count).toBe(6);
      for (const frame of held) { send(frame); send(frame); }
      await tx;
      await h.flush();
      expect(page.value("a")?.count).toBe(6);
      expect(page.rows.get("a")?.waiting).toBe(false);
      if (first === "data") {
        gate.mockRestore();
        await h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
        await h.flush();
        expect(page.value("a")?.count).toBe(7);
        send(held[0]!);
        await h.flush();
        expect(page.value("a")?.count).toBe(7);
      }
    } finally { await h.dispose(); }
  });

  it("correlates follower cuts and operation IDs even when a tab relay resequences writes", async () => {
    const h = fixture();
    const listeners = new Set<(event: { data: unknown }) => void>();
    class Channel {
      addEventListener(_: string, fn: (e: { data: unknown }) => void) { listeners.add(fn); }
      removeEventListener(_: string, fn: (e: { data: unknown }) => void) { listeners.delete(fn); }
      postMessage(data: unknown) { for (const fn of listeners) fn({ data }); }
      close() {}
    }
    const leader = createBroadcastTabTransport({ role: "leader", channelCtor: Channel, upstream: h.transport.client });
    const follower = createBroadcastTabTransport({ role: "follower", channelCtor: Channel, tabId: "peer" });
    const client = db.createClient({ transport: follower, views: [all] });
    try {
      const page = client.mount(all);
      await h.flush();
      const send = h.transport.server.send.bind(h.transport.server);
      const held: Parameters<typeof send>[0][] = [];
      vi.spyOn(h.transport.server, "send").mockImplementation(message => {
        if (message.type === "frame" && message.frame.cutId !== "@ack") held.push(message);
        else send(message);
      });
      await client.db.counters.increment("a", "count");
      expect(page.value("a")?.count).toBe(6);
      for (const frame of held) send(frame);
      await h.flush();
      expect(page.value("a")?.count).toBe(6);
      expect(page.rows.get("a")?.waiting).toBe(false);
    } finally { client.dispose(); follower.close(); leader.close(); await h.dispose(); }
  });

  it("keeps an optimistic value when a duplicate acknowledgement overtakes its inclusion frame", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      const send = h.transport.server.send.bind(h.transport.server);
      const held: Parameters<typeof send>[0][] = [];
      const outgoing = vi.spyOn(h.transport.client, "send");
      let lose = true;
      vi.spyOn(h.transport.server, "send").mockImplementation(message => {
        if (message.type === "frame" && message.frame.atomicOperationId) held.push(message);
        else if (lose && message.type === "frame" && message.frame.cutId === "@ack") lose = false;
        else send(message);
      });
      const tx = h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
      await h.flush();
      expect(held).toHaveLength(1);
      // Turn over the fast ack cache without adding client-side optimistic edits.
      const request = outgoing.mock.calls.find(([m]) => m.type === "mutateBatch")![0];
      for (let i = 0; i < 512; i++) {
        const edit = structuredClone(request) as any;
        edit.clientSeq += i + 1;
        edit.ops[0].key = edit.ops[0].row.operationId = Date.now() + ":" + crypto.randomUUID();
        edit.ops[0].row.steps[0].key = "b";
        h.transport.client.send(edit);
      }
      await h.flush();
      await vi.waitFor(() => expect(held).toHaveLength(513), { timeout: 4500 });
      expect(page.value("a")?.count).toBe(6);
      await tx.retry();
      expect(page.value("a")?.count).toBe(6);
      for (const frame of held) send(frame);
      await h.flush();
      expect(page.value("a")?.count).toBe(6);
      expect(page.rows.get("a")?.waiting).toBe(false);
    } finally { await h.dispose(); }
  });

  it("does not report a committed deletion as rejected if its row can no longer be authorized", async () => {
    const h = createMemoryHarness({ tables: db, views: [all], initialData, server: {
      authorize: ({ op, row }) => op !== "delete" || (row as Counter | undefined)?.cost === 10,
    } });
    try {
      const page = h.client.mount(all);
      await h.flush();
      const tx = h.client.tx.batch(b => {
        b.atomic(counters, "a", { count: atomic.add(1) });
        b.delete(counters, "b");
      });
      await tx;
      await expect(tx.retry!().settled).rejects.toThrow();
      expect(h.client.inspect().atomicOperations[0]?.state).toBe("uncertain");
      expect(page.value("a")?.count).toBe(6);
      expect(page.value("b")).toBeUndefined();
    } finally { await h.dispose(); }
  });

  it("resolves a lost acknowledgement by replaying the same operation with no mounted rows", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      page.dispose();
      const send = h.transport.server.send.bind(h.transport.server);
      let lose = true;
      vi.spyOn(h.transport.server, "send").mockImplementation(message => {
        if (lose && message.type === "frame" && message.frame.cutId === "@ack") { lose = false; return; }
        send(message);
      });
      const tx = h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
      await h.flush();
      expect(h.client.pendingMutations()).toBe(1);
      await tx.retry();
      await tx;
      const next = h.client.mount(all);
      await h.flush();
      expect(next.value("a")?.count).toBe(6);
      h.client.resetSession();
      expect(h.client.inspect().atomicOperations).toEqual([]);
      await expect(tx.retry().settled).rejects.toThrow();
    } finally { await h.dispose(); }
  });

  it("keeps each accepted effect after fast-cache eviction and refuses expired retries", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      const inc = () => h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
      const first = inc();
      await first;
      page.dispose();
      for (let i = 0; i < 520; i++) await inc();
      await first.retry();
      const next = h.client.mount(all);
      await h.flush();
      expect(next.value("a")?.count).toBe(526);
      const snapshot = h.client.inspect().atomicOperations;
      expect(snapshot.length).toBeLessThanOrEqual(128);
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 310_000);
      try { await expect(first.retry().settled).rejects.toThrow(/expired/); }
      finally { now.mockRestore(); }
    } finally { await h.dispose(); }
  });

  it("keeps the original decision when a rejected intent is retried after values change", async () => {
    const h = fixture();
    try {
      const page = h.client.mount(all);
      await h.flush();
      const failed = h.client.tx.atomic(counters, "b", { count: atomic.add(-2) });
      await expect(failed.settled).rejects.toThrow();
      await h.client.tx.atomic(counters, "b", { count: atomic.add(5) });
      await expect(failed.retry().settled).rejects.toThrow();
      expect(page.value("b")?.count).toBe(6);
      const applied = h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
      await applied;
      h.server.delete(counters, "a");
      h.server.insert(counters, { id: "a", count: 40, version: 1, cost: 0 });
      await applied.retry();
      await h.flush();
      expect(page.value("a")?.count).toBe(40);
    } finally { await h.dispose(); }
  });

  it("keeps confirmed rows isolated across two rapid intents and a remote edit", async () => {
    const app = createMultiClientTestApp(options);
    try {
      const a = app.client("a"), b = app.client("b");
      const page = a.client.mount(all);
      b.client.mount(all);
      await app.settle();
      a.network.delayMutations();
      const first = a.db.counters.increment("a", "count");
      const second = a.db.counters.increment("a", "count");
      expect(page.value("a")?.count).toBe(7);
      await b.db.counters.increment("a", "count");
      await app.settle();
      expect(page.value("a")?.count).toBe(8);
      a.network.releaseMutations(1);
      await first;
      await app.settle();
      expect(page.value("a")?.count).toBe(8);
      expect(a.pending.field(counters, "a", "count")).toBe(true);
      a.network.disconnect();
      await expect(second.settled).rejects.toThrow(/uncertain/);
      expect(a.client.inspect().atomicOperations.at(-1)?.state).toBe("uncertain");
      expect(page.value("a")?.count).toBe(7);
      expect(a.network.queuedCount()).toBe(0);
      a.network.reconnect();
      a.network.releaseMutations();
      await app.settle();
      await second.retry();
      await app.settle();
      expect(page.value("a")?.count).toBe(8);
    } finally { await app.dispose(); }
  });

  it("never sends a mixed batch to a peer that only supports additions", async () => {
    const h = createMemoryHarness({ tables: db, views: [all], initialData,
      server: { scheduler: { advertisedCapabilities: ["atomicAddV1"] } } });
    try {
      h.client.mount(all);
      await h.flush();
      const send = vi.spyOn(h.transport.client, "send");
      await expect(h.client.tx.batch(b => {
        b.atomic(counters, "a", { count: atomic.add(1) });
        b.delete(counters, "b");
      }).settled).rejects.toThrow(/unsupported/);
      expect(send).not.toHaveBeenCalled();
      await h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
    } finally { await h.dispose(); }
  });

  it("refuses a server that does not negotiate the capability, even when it has CRUD", async () => {
    const h = createMemoryHarness({ tables: db, views: [all], initialData,
      server: { scheduler: { advertisedCapabilities: [] } } });
    try {
      h.client.mount(all);
      await h.flush();
      const send = vi.spyOn(h.transport.client, "send");
      await expect(h.client.tx.atomic(counters, "a", { count: atomic.add(1) }).settled).rejects.toThrow(/unsupported/);
      expect(send).not.toHaveBeenCalled();
    } finally { await h.dispose(); }
  });

  it("commits durable SQLite receipts, rolls back failed batches and deduplicates across authority restart", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const adapter = () => createSqlitePersistence(sqlite, { counters: { columns: [
      { prop: "id", primary: true }, { prop: "count", sqlType: "INTEGER" },
      { prop: "cost", sqlType: "INTEGER" }, { prop: "version", sqlType: "INTEGER" },
    ] } }, { autoMigrate: true });
    const persistence = adapter();
    persistence.seedIfEmpty(initialData);
    const start = () => createMemoryHarness({ tables: db, views: [all], initialData: persistence.loadInitial(),
      server: { persistence: adapter() } });
    const h = start();
    try {
      h.client.mount(all);
      await h.flush();
      sqlite.exec("CREATE TRIGGER refuse_b BEFORE UPDATE ON counters WHEN NEW.id = 'b' BEGIN SELECT RAISE(ABORT, 'rollback'); END");
      await expect(h.client.tx.batch(batch => {
        batch.atomic(counters, "a", { count: atomic.add(-1) });
        batch.atomic(counters, "b", { count: atomic.add(1) });
      }).settled).rejects.toThrow();
      expect(persistence.atomic!.read("counters", "a")?.count).toBe(5);
      expect(sqlite.prepare("SELECT * FROM __uivm_atomic_v1").all()).toHaveLength(0);
      await expect(h.client.tx.batch(batch => {
        batch.atomic(counters, "a", { count: atomic.add(-1) });
        batch.insert(counters, { id: "new", count: 1, cost: 3 });
        batch.patch(counters, "b", { cost: 8 });
      }).settled).rejects.toThrow();
      expect(persistence.atomic!.read("counters", "new")).toBeUndefined();
      expect(persistence.atomic!.read("counters", "a")?.count).toBe(5);
      expect(sqlite.prepare("SELECT * FROM __uivm_atomic_v1").all()).toHaveLength(0);
      sqlite.exec("DROP TRIGGER refuse_b");
      await h.client.tx.batch(batch => {
        batch.atomic(counters, "a", { count: atomic.add(-1) });
        batch.insert(counters, { id: "new", count: 1, cost: 3 });
        batch.patch(counters, "b", { cost: 8 });
      }).settled;
      expect(persistence.atomic!.read("counters", "b")).toMatchObject({ cost: 8, version: 2 });
      await h.client.tx.batch(batch => {
        batch.atomic(counters, "a", { count: atomic.add(1) });
        batch.delete(counters, "new");
      }).settled;
      expect(persistence.atomic!.read("counters", "new")).toBeUndefined();
      const spy = vi.spyOn(h.transport.client, "send");
      await h.client.tx.atomic(counters, "a", { count: atomic.add(1) });
      const request = spy.mock.calls.find(([m]) => m.type === "mutateBatch")![0];
      const another = new DatabaseSync(":memory:");
      try {
        const independent = createSqlitePersistence(another, {});
        expect(independent.atomic!.authority).not.toBe(persistence.atomic!.authority);
        expect(adapter().atomic!.authority).toBe(persistence.atomic!.authority);
      } finally { another.close(); }
      await h.dispose();
      const next = start();
      try {
        const replies = vi.spyOn(next.transport.server, "send");
        next.transport.client.send(request);
        await next.flush();
        expect(replies.mock.calls[0]?.[0]).toMatchObject({ frame: { deltas: [{ weight: 1,
          value: { value: { outcome: "duplicate" } } }] } });
        const changed = structuredClone(request) as any;
        changed.ops[0].row.steps[0].changes.count.add = 3;
        next.transport.client.send(changed);
        await next.flush();
        expect(replies.mock.calls[1]?.[0]).toMatchObject({ frame: { deltas: [{ weight: -1 }] } });
        expect(persistence.atomic!.read("counters", "a")?.count).toBe(6);
      } finally { await next.dispose(); }
    } finally { await h.dispose(); sqlite.close(); }
  });

  it.each(["before commit", "after commit", "after broadcast"])(
    "recovers the same mixed intent after a SQLite restart %s", async point => {
      const sqlite = new DatabaseSync(":memory:");
      const adapter = () => createSqlitePersistence(sqlite, { counters: { columns: [
        { prop: "id", primary: true }, { prop: "count", sqlType: "INTEGER" },
        { prop: "cost", sqlType: "INTEGER" }, { prop: "version", sqlType: "INTEGER" },
      ] } }, { autoMigrate: true });
      const first = adapter();
      first.seedIfEmpty(initialData);
      const start = (persistence: ReturnType<typeof adapter>) => createMemoryHarness({
        tables: db, views: [all], initialData: persistence.loadInitial(), server: { persistence },
      });
      const h = start(first);
      try {
        const page = h.client.mount(all);
        await h.flush();
        const sent = vi.spyOn(h.transport.client, "send");
        const commit = first.atomic!.commit.bind(first.atomic);
        vi.spyOn(first.atomic!, "commit").mockImplementation((receipt, changes) => {
          if (point === "before commit") throw new Error("interrupted before commit");
          const outcome = commit(receipt, changes);
          if (point === "after commit") throw new Error("interrupted before publication");
          return outcome;
        });
        const send = h.transport.server.send.bind(h.transport.server);
        vi.spyOn(h.transport.server, "send").mockImplementation(message => {
          if (message.type !== "frame" || message.frame.cutId !== "@ack") send(message);
        });
        const tx = h.client.tx.batch(b => {
          b.atomic(counters, "a", { count: atomic.add(-1) });
          b.insert(counters, { id: "split", count: 1, cost: 7 });
        });
        const pending = tx.settled.catch(() => {});
        await h.flush();
        expect(page.value("a")?.count).toBe(point === "after broadcast" ? 4 : 5);
        expect(first.atomic!.read("counters", "a")?.count).toBe(point === "before commit" ? 5 : 4);
        const original = sent.mock.calls.find(([m]) => m.type === "mutateBatch")![0];
        await h.dispose();
        await pending;
        const next = start(adapter());
        try {
          const live = next.client.mount(all);
          await next.flush();
          next.transport.client.send(original);
          await next.flush();
          expect(live.value("a")).toMatchObject({ count: 4, version: 2 });
          expect(live.value("split")).toMatchObject({ count: 1, version: 1 });
          expect(sqlite.prepare("SELECT * FROM __uivm_atomic_v1").all()).toHaveLength(1);
        } finally { await next.dispose(); }
      } finally { await h.dispose(); sqlite.close(); }
    },
  );

  it("rechecks authorized SQLite rows under the write lock and preserves independent changes", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const persistence = createSqlitePersistence(sqlite, { counters: { columns: [
      { prop: "id", primary: true }, { prop: "count", sqlType: "INTEGER" },
      { prop: "cost", sqlType: "INTEGER" }, { prop: "version", sqlType: "INTEGER" },
    ] } }, { autoMigrate: true });
    persistence.seedIfEmpty(initialData);
    const decisions: number[] = [];
    const h = createMemoryHarness({ tables: db, views: [all], initialData, server: {
      persistence, session: { owner: "alice" }, atomicScope: session => (session as { owner: string }).owner,
      authorizeAtomic: async ({ before, after }) => {
        decisions.push(Number(before.count));
        if (decisions.length === 1) {
          // Another writer commits while authorization is awaiting an external decision.
          await Promise.resolve();
          sqlite.exec("UPDATE counters SET count = 10, cost = 12, version = 2 WHERE id = 'a'");
        }
        return Number(after.count) - Number(before.count) === 2;
      },
    } });
    try {
      const page = h.client.mount(all);
      await h.flush();
      await h.client.tx.atomic(counters, "a", { count: atomic.add(2) });
      expect(decisions).toEqual([5, 10]);
      expect(page.value("a")).toMatchObject({ count: 12, version: 3 });
      expect(persistence.atomic!.read("counters", "a")).toMatchObject({ count: 12, cost: 12, version: 3 });
      await expect(h.client.tx.atomic(counters, "a", { count: atomic.add(1) }).settled).rejects.toThrow();
      expect(page.value("a")?.count).toBe(12);
    } finally { await h.dispose(); sqlite.close(); }
  });
});
