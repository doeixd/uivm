import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { atomic, defineDb, server, view } from "@doeixd/uivm/client";
import { createSqlitePersistence } from "@doeixd/uivm/drizzle";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { SEED_ISSUES } from "../src/db/solid-seed.js";

// Exercise the SQLite-only planning feature separately from the deployed D1 schema.
it("transfers an estimate between Pulse issues only if both are editable", async () => {
  const [from, to, locked] = SEED_ISSUES.slice(0, 3).map(issue => issue.id) as [string, string, string];
  const db = defineDb({
    estimates: server<{ id: string; minutes: number }>({
      key: "id", authorize: ({ key }) => key !== locked,
    }).withAtomic({ minutes: atomic.integer({ min: 0, maxStep: 15 }) }),
  });
  const { estimates } = db.tables;
  const plan = view("planning", {
    from: { estimates },
    query: (q, t) => q.from({ e: t.estimates }).select(({ e }) => ({ id: e.id, minutes: e.minutes })),
  });
  const sqlite = new DatabaseSync(":memory:");
  const persistence = createSqlitePersistence(sqlite, {
    estimates: { columns: [{ prop: "id", primary: true }, { prop: "minutes", sqlType: "INTEGER" }] },
  }, { autoMigrate: true });
  persistence.seedIfEmpty({ estimates: [from, to, locked].map(id => ({ id, minutes: 30 })) });
  const h = createMemoryHarness({
    tables: db, views: [plan], initialData: persistence.loadInitial(), server: { persistence },
  });
  try {
    const mounted = h.client.mount(plan);
    await h.flush();
    const transfer = (destination: string) => h.client.tx.batch(batch => {
      batch.atomic(estimates, from, { minutes: atomic.add(-15) });
      batch.atomic(estimates, destination, { minutes: atomic.add(15) });
    });
    const check = (expected: number[]) => {
      const read = sqlite.prepare("SELECT minutes FROM estimates WHERE id = ?");
      expect([from, to, locked].map(id => read.get(id)?.minutes)).toEqual(expected);
      expect([from, to, locked].map(id => mounted.rows.value(id)?.minutes)).toEqual(expected);
    };
    await expect(transfer(locked).settled).rejects.toThrow();
    await h.flush();
    check([30, 30, 30]);
    await transfer(to).settled;
    await h.flush();
    check([15, 45, 30]);
  } finally {
    await h.dispose();
    sqlite.close();
  }
});
