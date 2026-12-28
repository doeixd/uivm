import { afterEach, describe, expect, it, vi } from "vitest";
import { Schema, isIvmValidationError } from "@doeixd/uivm-core";
import {
  applyTableDefaults,
  createDb,
  createId,
  createInMemoryTransport,
  defineView,
  hydrateFromWindow,
  localTable,
  table,
  validateTableRow,
  type ConfirmedSnapshot,
} from "../src/client-entry.js";
import { createServer } from "../src/server.js";
import { createFormHandler } from "../src/form.js";

interface Issue {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: "backlog" | "open" | "done";
  readonly priority: "low" | "medium" | "high";
  readonly seq: number;
  readonly version: number;
}

interface Toast {
  readonly id: string;
  readonly kind: "info" | "error";
  readonly message: string;
  readonly seq: number;
}

describe("applyTableDefaults & table({ defaults, rules })", () => {
  it("applies static & factory defaults with caller precedence, defaultId, versionColumn, and strips prototype-pollution keys", () => {
    let seq = 0;
    let idSeq = 0;
    const issues = table<Issue>("issues", {
      defaultId: () => `iss-${++idSeq}`,
      versionColumn: "version",
      defaults: () => ({
        status: "backlog",
        priority: "medium",
        seq: ++seq,
      }),
    });

    const malicious = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"projectId":"p1","title":"Ship"}',
    );
    const first = applyTableDefaults(issues, { ...malicious, priority: undefined });

    expect(first).toEqual({
      id: "iss-1",
      projectId: "p1",
      title: "Ship",
      status: "backlog",
      priority: "medium",
      seq: 1,
      version: 1,
    });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(first, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(first, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(first, "prototype")).toBe(false);

    // Caller overrides take precedence and custom id/version skip defaultId/version=1
    const second = applyTableDefaults(issues, {
      id: "custom-9",
      projectId: "p2",
      title: "Override",
      status: "done",
      version: 4,
    });
    expect(second).toEqual({
      id: "custom-9",
      projectId: "p2",
      title: "Override",
      status: "done",
      priority: "medium",
      seq: 2,
      version: 4,
    });
    expect(idSeq).toBe(1);

    // Empty string key triggers defaultId
    const third = applyTableDefaults(issues, { id: "", projectId: "p3", title: "Empty ID" });
    expect(third.id).toBe("iss-2");
  });

  it("evaluates static object defaults and strips forbidden keys from defaults too", () => {
    const rawDefaults = JSON.parse('{"__proto__":{"evil":1},"status":"open","priority":"low"}');
    const tbl = table<Issue>("issues_static", {
      defaults: rawDefaults,
    });
    const row = applyTableDefaults(tbl, { id: "1", projectId: "p1", title: "Hi", seq: 1, version: 1 });
    expect(row.status).toBe("open");
    expect(row.priority).toBe("low");
    expect(({} as { evil?: number }).evil).toBeUndefined();
  });

  it("evaluates rules in validateTableRow and merges schema + rules + validate issues", () => {
    const RowSchema = Schema.Struct({
      id: Schema.String,
      projectId: Schema.String,
      title: Schema.String,
      status: Schema.Literals(["backlog", "open", "done"]),
      priority: Schema.Literals(["low", "medium", "high"]),
      seq: Schema.Number,
      version: Schema.Number,
    });

    const issues = table<Issue>("issues", {
      schema: RowSchema,
      rules: {
        title: (v) => (v.trim().length > 0 && v.length <= 20) || "Title must be 1-20 chars",
        projectId: (v) => v.trim().length > 0 || "Project is required",
      },
      validate: (row) =>
        row.status === "done" && row.priority === "high"
          ? [{ path: "status", message: "High priority cannot start done" }]
          : true,
    });

    // All valid
    const ok = validateTableRow(issues, {
      id: "1",
      projectId: "p1",
      title: "Valid",
      status: "backlog",
      priority: "medium",
      seq: 1,
      version: 1,
    });
    expect(ok.ok).toBe(true);

    // Rules + validate both fail and merge cleanly
    const badRulesAndValidate = validateTableRow(issues, {
      id: "1",
      projectId: "",
      title: "   ",
      status: "done",
      priority: "high",
      seq: 1,
      version: 1,
    });
    expect(badRulesAndValidate.ok).toBe(false);
    if (!badRulesAndValidate.ok) {
      expect(badRulesAndValidate.issues).toEqual([
        { path: "title", message: "Title must be 1-20 chars" },
        { path: "projectId", message: "Project is required" },
        { path: "status", message: "High priority cannot start done" },
      ]);
      expect(badRulesAndValidate.fieldErrors).toEqual({
        title: "Title must be 1-20 chars",
        projectId: "Project is required",
        status: "High priority cannot start done",
      });
    }

    // Schema failure on `seq` merges with `rules` failure on `title`
    const badAll = validateTableRow(issues, {
      id: "1",
      projectId: "p1",
      title: "",
      status: "backlog",
      priority: "low",
      seq: "not-a-number" as unknown as number,
      version: 1,
    });
    expect(badAll.ok).toBe(false);
    if (!badAll.ok) {
      expect(badAll.fieldErrors.seq).toBeDefined();
      expect(badAll.fieldErrors.title).toBe("Title must be 1-20 chars");
      expect(badAll.issues.length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("defaults across client.tx, client.db, tx.batch, and createFormHandler", () => {
  it("applies table defaults once in tx.insert, tx.upsert, tx.batch, and db.x.insert", async () => {
    let seq = 0;
    let idSeq = 0;
    const issues = table<Issue>("issues", {
      defaultId: () => `iss-${++idSeq}`,
      versionColumn: "version",
      defaults: () => ({
        status: "backlog",
        priority: "medium",
        seq: ++seq,
      }),
    });

    const allIssues = defineView({
      name: "allIssues",
      tables: { issues },
      query: (q, t) => q.from({ i: t.issues }),
    });

    const db = createDb({ issues });
    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      tables: db.serverTables,
      views: [allIssues],
    });
    const client = db.createClient({
      transport: transport.client,
      views: [allIssues],
    });

    const mounted = client.mount(allIssues);

    // 1. db.issues.insert with partial row
    await client.db.issues.insert({ projectId: "p1", title: "From db.insert" });
    // 2. tx.upsert with partial row (inserts because key is generated)
    await client.tx.upsert(issues, { projectId: "p1", title: "From tx.upsert" });
    // 3. tx.batch insert + upsert
    await client.tx.batch((tx) => {
      tx.insert(issues, { projectId: "p2", title: "From batch insert" });
      tx.upsert(issues, { projectId: "p2", title: "From batch upsert" });
    });

    const rows = mounted.values();
    expect(rows).toHaveLength(4);
    expect(seq).toBe(4); // defaults factory invoked ONCE per row, never double-invoked!
    expect(idSeq).toBe(4);
    expect(rows.map((r) => ({ id: r.id, status: r.status, seq: r.seq, version: r.version }))).toEqual([
      { id: "iss-1", status: "backlog", seq: 1, version: 1 },
      { id: "iss-2", status: "backlog", seq: 2, version: 1 },
      { id: "iss-3", status: "backlog", seq: 3, version: 1 },
      { id: "iss-4", status: "backlog", seq: 4, version: 1 },
    ]);

    mounted.dispose();
    client.dispose();
    server.close();
  });

  it("createFormHandler applies table defaults and enforces table rules before inserting", async () => {
    let seq = 0;
    const issues = table<Issue>("issues", {
      defaultId: () => createId(),
      versionColumn: "version",
      defaults: () => ({
        status: "backlog",
        priority: "medium",
        seq: ++seq,
      }),
      rules: {
        title: (v) => (typeof v === "string" && v.trim().length > 0) || "Title is required",
      },
    });

    const transport = createInMemoryTransport();
    const server = createServer({
      transport: transport.server,
      tables: [issues],
      views: [],
    });

    const forms = createFormHandler(server, {
      forms: { issues },
    });

    // Valid HTML form POST without status/priority/seq/id/version
    const okReq = new Request("http://uivm.local/api/uivm/form/issues", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ projectId: "p1", title: "No-JS Issue" }),
    });
    const okRes = await forms.handle(okReq);
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; value: Issue };
    expect(okJson.ok).toBe(true);
    expect(okJson.value.title).toBe("No-JS Issue");
    expect(okJson.value.status).toBe("backlog");
    expect(okJson.value.priority).toBe("medium");
    expect(okJson.value.seq).toBe(1);
    expect(okJson.value.version).toBe(1);
    expect(okJson.value.id.length).toBeGreaterThan(0);

    // Invalid HTML form POST triggers `rules.title` with structured `issues`
    const badReq = new Request("http://uivm.local/api/uivm/form/issues", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ projectId: "p1", title: "   " }),
    });
    const badRes = await forms.handle(badReq);
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as {
      ok: boolean;
      error: { _tag: string; issues: Array<{ path?: string; message: string }> };
    };
    expect(badJson.ok).toBe(false);
    expect(badJson.error._tag).toBe("IvmValidationError");
    expect(badJson.error.issues).toEqual([{ path: "title", message: "Title is required" }]);

    server.close();
  });
});

describe("Local table lifecycle: maxRows & ttlMs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects invalid maxRows (< 1)", () => {
    expect(() => localTable<Toast>("bad_zero", { maxRows: 0 })).toThrow(RangeError);
    expect(() => localTable<Toast>("bad_neg", { maxRows: -2 })).toThrow(RangeError);
    expect(() => localTable<Toast>("bad_nan", { maxRows: Number.NaN })).toThrow(RangeError);
  });

  it("evicts oldest keys FIFO synchronously on insert so subscribers never observe length > maxRows", () => {
    let seq = 0;
    const toasts = localTable<Toast>("toasts", {
      defaultId: () => `t-${seq + 1}`,
      defaults: () => ({ seq: ++seq }),
      maxRows: 3,
    });

    const db = createDb({ toasts });
    const transport = createInMemoryTransport();
    const client = db.createClient({
      transport: transport.client,
      views: [],
    });

    const observedLengths: number[] = [];
    const unsub = client.db.toasts.stream.subscribe(() => {
      observedLengths.push(client.db.toasts.stream.values().length);
    });

    client.db.toasts.insert({ kind: "info", message: "One" });
    client.db.toasts.insert({ kind: "info", message: "Two" });
    client.db.toasts.insert({ kind: "info", message: "Three" });
    client.db.toasts.insert({ kind: "error", message: "Four" });
    client.db.toasts.insert({ kind: "info", message: "Five" });

    unsub();

    // At NO point did any subscriber observe > 3 rows!
    expect(Math.max(...observedLengths)).toBeLessThanOrEqual(3);
    expect(client.db.toasts.stream.values().map((t) => t.message)).toEqual([
      "Three",
      "Four",
      "Five",
    ]);

    client.dispose();
  });

  it("auto-expires rows with fixed and per-row ttlMs, resets timer on update, cancels on delete/resetSession/dispose", () => {
    vi.useFakeTimers();

    let seq = 0;
    const toasts = localTable<Toast>("toasts", {
      defaultId: () => `t-${++seq}`,
      defaults: () => ({ seq }),
      ttlMs: (row) => (row.kind === "error" ? 500 : row.message === "sticky" ? undefined : 200),
    });

    const db = createDb({ toasts });
    const transport = createInMemoryTransport();
    const client = db.createClient({
      transport: transport.client,
      views: [],
    });

    client.db.toasts.insert({ id: "info-1", kind: "info", message: "Quick" });
    client.db.toasts.insert({ id: "err-1", kind: "error", message: "Long" });
    client.db.toasts.insert({ id: "sticky-1", kind: "info", message: "sticky" });
    client.db.toasts.insert({ id: "del-1", kind: "info", message: "Manual delete" });

    expect(client.db.toasts.stream.values()).toHaveLength(4);

    // Manual delete cancels timer cleanly
    client.db.toasts.delete("del-1");
    expect(client.db.toasts.stream.values()).toHaveLength(3);

    // Advance 150ms and update info-1 -> resets its 200ms timer (now expires at t=350ms!)
    vi.advanceTimersByTime(150);
    client.db.toasts.patch("info-1", { message: "Refreshed" });

    // Advance another 100ms (t=250ms): original 200ms passed, but info-1 is STILL alive!
    vi.advanceTimersByTime(100);
    expect(client.db.toasts.stream.value("info-1")?.message).toBe("Refreshed");
    expect(client.db.toasts.stream.value("err-1")?.message).toBe("Long");

    // Advance another 110ms (t=360ms): info-1 now expires, err-1 and sticky-1 remain
    vi.advanceTimersByTime(110);
    expect(client.db.toasts.stream.value("info-1")).toBeUndefined();
    expect(client.db.toasts.stream.value("err-1")).toBeDefined();
    expect(client.db.toasts.stream.value("sticky-1")).toBeDefined();

    // Advance another 200ms (t=560ms): err-1 expires, sticky-1 stays forever
    vi.advanceTimersByTime(200);
    expect(client.db.toasts.stream.value("err-1")).toBeUndefined();
    expect(client.db.toasts.stream.value("sticky-1")).toBeDefined();

    // resetSession({ clearLocal: true }) cancels pending timers
    client.db.toasts.insert({ id: "sess-1", kind: "info", message: "Will be cleared" });
    expect(vi.getTimerCount()).toBe(1);
    client.resetSession({ clearLocal: true });
    expect(client.db.toasts.stream.values()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    // dispose() cancels pending timers and guards callbacks
    client.db.toasts.insert({ id: "disp-1", kind: "error", message: "Disposing" });
    expect(vi.getTimerCount()).toBe(1);
    client.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
  });
});

describe("hydrateFromWindow", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__UIVM_SSR__;
    delete (globalThis as Record<string, unknown>).__CUSTOM_SSR__;
  });

  function makeClient() {
    const issues = table<Issue>("issues");
    const allIssues = defineView({
      name: "allIssues",
      tables: { issues },
      query: (q, t) => q.from({ i: t.issues }),
    });
    const db = createDb({ issues });
    const transport = createInMemoryTransport();
    const client = db.createClient({
      transport: transport.client,
      views: [allIssues],
    });
    return { client, allIssues };
  }

  it("returns undefined when global key is absent", () => {
    const { client } = makeClient();
    expect(hydrateFromWindow(client)).toBeUndefined();
    client.dispose();
  });

  it("hydrates { snapshot, extra } payload and consumes global by default", () => {
    const { client, allIssues } = makeClient();
    const snapshot: ConfirmedSnapshot = {
      watermark: "12",
      tables: {
        issues: [
          {
            id: "i1",
            projectId: "p1",
            title: "Hydrated",
            status: "open",
            priority: "high",
            seq: 1,
            version: 2,
          },
        ],
      },
    };
    (globalThis as Record<string, unknown>).__UIVM_SSR__ = {
      snapshot,
      extra: { role: "admin" },
    };

    const payload = hydrateFromWindow<{ readonly role: string }>(client);
    expect(payload).toEqual({ snapshot, extra: { role: "admin" } });
    expect((globalThis as Record<string, unknown>).__UIVM_SSR__).toBeUndefined();

    const mounted = client.mount(allIssues);
    expect(mounted.values()).toHaveLength(1);
    expect(mounted.values()[0]!.title).toBe("Hydrated");
    expect(client.lastWatermark).toBe(12n);

    mounted.dispose();
    client.dispose();
  });

  it("supports raw ConfirmedSnapshot shape, custom globalKey, and consume: false", () => {
    const { client, allIssues } = makeClient();
    const snapshot: ConfirmedSnapshot = {
      watermark: "7",
      tables: {
        issues: [
          {
            id: "i2",
            projectId: "p1",
            title: "Raw Snapshot",
            status: "backlog",
            priority: "low",
            seq: 2,
            version: 1,
          },
        ],
      },
    };
    (globalThis as Record<string, unknown>).__CUSTOM_SSR__ = snapshot;

    const payload = hydrateFromWindow(client, {
      globalKey: "__CUSTOM_SSR__",
      consume: false,
    });
    expect(payload).toEqual({ snapshot });
    expect((globalThis as Record<string, unknown>).__CUSTOM_SSR__).toBe(snapshot);

    const mounted = client.mount(allIssues);
    expect(mounted.values()[0]!.title).toBe("Raw Snapshot");
    mounted.dispose();
    client.dispose();
  });

  it("throws IvmHydrationError on malformed SSR global payload", () => {
    const { client } = makeClient();
    (globalThis as Record<string, unknown>).__UIVM_SSR__ = { watermark: "not-digits", tables: {} };
    expect(() => hydrateFromWindow(client)).toThrow(/Invalid hydration snapshot/);
    expect(isIvmValidationError(new Error("x"))).toBe(false);
    client.dispose();
  });
});
