import { DatabaseSync } from "node:sqlite";
import { expect, expectTypeOf, it } from "vitest";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { atomic, defineDb, view, type AtomicChanges } from "@doeixd/uivm/client";
import { createSqlitePersistence, tableFromDrizzle } from "@doeixd/uivm/drizzle";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { SEED_ISSUES } from "../src/db/solid-seed.js";

// Exercise planning on a separate Drizzle table without changing the public demo schema.
it("transfers an estimate between Pulse issues only if both are editable", async () => {
  const [from, to, locked] = SEED_ISSUES.slice(0, 3).map(issue => issue.id) as [string, string, string];
  const estimatesTable = sqliteTable("estimates", {
    id: text("id").primaryKey(),
    minutes: integer("minutes").notNull(),
    version: integer("version").notNull(),
  });
  const db = defineDb({
    estimates: tableFromDrizzle(estimatesTable, {
      versionColumn: "version", authorize: ({ key }) => key !== locked,
      atomic: { minutes: atomic.integer({ min: 0, maxStep: 15 }) },
    }),
  });
  const { estimates } = db.tables;
  const plan = view("planning", {
    from: { estimates },
    query: (q, t) => q.from({ e: t.estimates }).select(({ e }) => ({ id: e.id, minutes: e.minutes })),
  });
  const sqlite = new DatabaseSync(":memory:");
  const persistence = createSqlitePersistence(sqlite, {
    estimates: estimatesTable,
  }, { autoMigrate: true });
  persistence.seedIfEmpty({ estimates: [from, to, locked].map(id => ({ id, minutes: 30, version: 1 })) });
  const h = createMemoryHarness({
    tables: db, views: [plan], initialData: persistence.loadInitial(), server: { persistence },
  });
  try {
    const mounted = h.client.mount(plan);
    expectTypeOf<keyof AtomicChanges<typeof estimates>>().toEqualTypeOf<"minutes">();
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
    sqlite.exec("CREATE TRIGGER corrupt_first AFTER UPDATE ON estimates WHEN NEW.minutes = 45 BEGIN UPDATE estimates SET minutes = 0 WHERE minutes = 15; END");
    await expect(transfer(to).settled).rejects.toThrow();
    await h.flush();
    check([30, 30, 30]);
    sqlite.exec("DROP TRIGGER corrupt_first");
    await transfer(to).settled;
    await h.flush();
    check([15, 45, 30]);
  } finally {
    await h.dispose();
    sqlite.close();
  }
});
