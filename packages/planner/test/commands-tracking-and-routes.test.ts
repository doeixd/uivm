import { describe, expect, it } from "vitest";
import {
  AsyncResult,
  Cause,
  IvmAuthError,
  IvmConflictError,
  IvmValidationError,
  Option,
  Schema,
  isIvmConflictError,
} from "@doeixd/uivm-core";
import { createDb } from "../src/db.js";
import { defineView, eq, localSingleton, param, table } from "../src/query.js";
import { view } from "../src/view-builder.js";
import {
  affectsTarget,
  bindCommands,
  command,
  createRowStatusSelectors,
  createSubmissionTracker,
  defineCommands,
  withCommands,
} from "../src/commands-and-tracking.js";
import { createMultiClientTestApp } from "../src/multi-client-testing.js";
import {
  RouteContractError,
  classifyRequiredView,
  createRouteStageRunner,
  defineContractRouter,
  planFragmentDag,
  resolveRouteFragments,
  route,
  routeFragment,
  routeView,
} from "../src/route-contract.js";
import { createServer } from "../src/server.js";

// ---------------------------------------------------------------------------
// Shared test schema & views (Pulse-like domain with versioned issues)
// ---------------------------------------------------------------------------

interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly color: string;
}

interface IssueRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: "todo" | "in_progress" | "done";
  readonly done: boolean;
  readonly version: number;
}

function createPulseFixtureSchema() {
  const projects = table<ProjectRow>("projects", {
    key: "id",
    defaults: { color: "#6366f1" },
  });

  const issues = table<IssueRow>("issues", {
    key: "id",
    versionColumn: "version",
    defaults: {
      status: "todo",
      done: false,
      version: 1,
    },
    validate: (row) => {
      if (row.done !== (row.status === "done")) {
        return "Domain invariant violated: done must match status === 'done'";
      }
      if (!row.title || row.title.trim().length === 0) {
        return [{ path: "title", message: "Title must not be empty" }];
      }
      return true;
    },
  });

  const filters = localSingleton("filters", { search: "", hideDone: false });

  const db = createDb({ projects, issues, filters });

  const projectByIdView = view("projectById", {
    from: { projects },
    params: { projectId: param.string("") },
    query: (q, t, p) =>
      q
        .from({ projects: t.projects })
        .where(({ projects: row }) => eq(row.id, p.projectId))
        .select(({ projects: row }) => ({
          id: row.id,
          name: row.name,
          color: row.color,
        })),
  });

  const projectIssuesView = view("projectIssues", {
    from: { issues },
    params: { projectId: param.string("") },
    query: (q, t, p) =>
      q
        .from({ issues: t.issues })
        .where(({ issues: row }) => eq(row.projectId, p.projectId))
        .select(({ issues: row }) => ({
          id: row.id,
          projectId: row.projectId,
          title: row.title,
          status: row.status,
          done: row.done,
          version: row.version,
        })),
  });

  const issueDetailView = defineView({
    name: "issueDetail",
    tables: { issues },
    params: { issueId: param.string(""), projectId: param.string("") },
    query: (q, t) =>
      q
        .from({ issues: t.issues })
        .innerJoin({ $params: t.$params }, ({ issues: row, $params }) => eq(row.id, $params.issueId))
        .where(({ issues: row, $params }) => eq(row.projectId, $params.projectId))
        .select(({ issues: row }) => ({
          id: row.id,
          projectId: row.projectId,
          title: row.title,
          status: row.status,
          done: row.done,
          version: row.version,
        })),
  });

  const allIssuesView = defineView("allIssues", { issues }, (q, t) =>
    q.from({ issues: t.issues }),
  );

  return {
    db,
    projects,
    issues,
    filters,
    projectByIdView,
    projectIssuesView,
    issueDetailView,
    allIssuesView,
  };
}

const RenameIssueInput = Schema.Struct({
  id: Schema.String,
  title: Schema.String.check(Schema.isMinLength(1)),
});

const SetDoneInput = Schema.Struct({
  id: Schema.String,
  done: Schema.Boolean,
});

// ---------------------------------------------------------------------------
// 1. Composed Named Commands (.with, immutability, captured identity, invariants)
// ---------------------------------------------------------------------------

describe("Follow-up 6 §4: Composed named commands (.with)", () => {
  it("preserves original definitions untouched, removes bound keys at compile-time, and throws on runtime override", async () => {
    const { db, issues, allIssuesView } = createPulseFixtureSchema();

    const extendedDb = withCommands(db, ({ a, action }) => ({
      issues: {
        complete: a.issues.patch.with({
          changes: { done: true, status: "done" as const },
        }),
        rename: action({
          input: RenameIssueInput,
          run: ({ id, title }) => a.issues.patch({ id, changes: { title } }),
        }),
        setDone: action({
          input: SetDoneInput,
          run: ({ id, done }) =>
            a.issues.patch({
              id,
              changes: { done, status: done ? "done" : "in_progress" },
            }),
        }),
      },
    }));

    // Original db is NOT mutated (no global or in-place registry mutation)
    expect("commands" in db).toBe(false);
    expect(typeof (db as any).actions).toBe("function");

    // Original command preserved untouched when `.with(...)` creates narrowed command
    const originalRename = extendedDb.commands.issues.rename;
    const boundRenameDef = originalRename.with({ id: "i-1" });
    expect(originalRename.boundKeys.size).toBe(0);
    expect(boundRenameDef.boundKeys.has("id")).toBe(true);
    expect(boundRenameDef.bound).toEqual({ id: "i-1" });

    // Compile-time negative type check: bound key cannot be passed or re-bound
    if (false as boolean) {
      // @ts-expect-error bound parameter "id" cannot be overridden at call site
      boundRenameDef({ id: "i-2", title: "Nope" });
      // @ts-expect-error bound parameter "id" cannot be overridden via chained .with()
      boundRenameDef.with({ id: "i-2" });
    }

    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      commands: extendedDb.commands,
      initialData: {
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            title: "Initial",
            status: "todo",
            done: false,
            version: 1,
          },
          {
            id: "i-2",
            projectId: "p-core",
            title: "Other",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");
      const viewHandle = alice.client.mount(allIssuesView);
      await app.settle();

      const renameI1 = alice.a.issues.rename.with({ id: "i-1" });

      // Compile-time check on bound client command too
      if (false as boolean) {
        // @ts-expect-error bound key "id" is forbidden on bound client command
        renameI1({ id: "i-2", title: "Override" });
      }

      // Runtime override attempts throw synchronously
      expect(() => (renameI1 as any)({ id: "i-2", title: "Hack" })).toThrow(IvmValidationError);
      expect(() => (renameI1 as any).with({ id: "i-2" })).toThrow(IvmValidationError);
      expect(() => (boundRenameDef as any)({ id: "i-2", title: "Hack" })).toThrow(
        IvmValidationError,
      );

      // Original unbound command still accepts `id` cleanly
      const editOther = alice.a.issues.rename({ id: "i-2", title: "Updated Other" });
      await editOther.settled;
      expect(viewHandle.value("i-2")?.title).toBe("Updated Other");

      // Bound command updates its bound row cleanly
      const editI1 = renameI1({ title: "Updated I1" });
      await editI1.settled;
      expect(viewHandle.value("i-1")?.title).toBe("Updated I1");

      // Pre-bound `.complete` command sets both done and status atomically
      const completeI1 = alice.a.issues.complete.with({ id: "i-1" });
      await completeI1().settled;
      expect(viewHandle.value("i-1")).toMatchObject({ done: true, status: "done" });

      // Authoritative server invariant still rejects raw inconsistent patch (`done: true, status: "todo"`)
      const badPatch = alice.a.issues.patch({
        id: "i-2",
        changes: { done: true, status: "todo" },
      });
      await expect(badPatch.settled).rejects.toThrow(/Domain invariant/i);
      await app.settle();
      const i2Entry = viewHandle.rows.get("i-2");
      expect(i2Entry && AsyncResult.isFailure(i2Entry)).toBe(true);
      const i2Confirmed = i2Entry ? Option.getOrUndefined(AsyncResult.value(i2Entry)) : undefined;
      expect(i2Confirmed?.done).toBe(false);

      // Effective input schema validation rejects empty title before hitting server
      const emptyTitle = renameI1({ title: "" });
      await expect(emptyTitle.settled).rejects.toThrow(IvmValidationError);
      expect(emptyTitle.phase()).toBe("rejected");
      expect(alice.pending.field(issues, "i-1", "title")).toBe(false);

      viewHandle.dispose();
    } finally {
      await app.dispose({ assertClean: true });
    }
  });

  it("captures bound row identity at invocation time so a later route change cannot retarget an in-flight command", async () => {
    const { db, allIssuesView } = createPulseFixtureSchema();
    const commands = defineCommands(db, ({ a, action }) => ({
      issues: {
        rename: action({
          input: RenameIssueInput,
          run: ({ id, title }) => a.issues.patch({ id, changes: { title } }),
        }),
      },
    }));

    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      commands,
      initialData: {
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            title: "Original One",
            status: "todo",
            done: false,
            version: 1,
          },
          {
            id: "i-2",
            projectId: "p-core",
            title: "Original Two",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");
      const viewHandle = alice.client.mount(allIssuesView);
      await app.settle();

      // Simulate mutable route params state changing mid-flight
      const routeState = { issueId: "i-1" };
      const bindForCurrentRoute = () => alice.a.issues.rename.with({ id: routeState.issueId });

      // Delay mutations so the command stays in flight while route changes
      alice.network.delayMutations();
      const renameActive = bindForCurrentRoute();
      const inFlight = renameActive({ title: "Renamed One" });
      await inFlight.applied;

      // User navigates immediately to issue i-2 before i-1's mutation reaches the server!
      routeState.issueId = "i-2";

      // Release mutations and settle
      alice.network.releaseMutations();
      await inFlight.settled;
      await app.settle();

      // In-flight write targeted i-1 and NEVER touched i-2!
      expect(viewHandle.value("i-1")?.title).toBe("Renamed One");
      expect(viewHandle.value("i-2")?.title).toBe("Original Two");

      viewHandle.dispose();
    } finally {
      await app.dispose({ assertClean: true });
    }
  });

  it("supports custom explicit affects declarations and server authorize enforcement", async () => {
    const { db, issues, allIssuesView } = createPulseFixtureSchema();
    let allowWrites = true;

    const commands = defineCommands(db, ({ a, command: defineCmd }) => ({
      issues: {
        archiveWithCustomAffects: defineCmd<{ readonly id: string }, void>({
          affects: ({ input, q }) => [
            q.issues.byId(input.id).field("status"),
            q.issues.byId(input.id).field("done"),
          ],
          run: ({ id }) => a.issues.patch({ id, changes: { status: "done", done: true } }),
        }),
      },
    }));

    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      commands,
      server: {
        authorize: () => allowWrites,
      },
      initialData: {
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            title: "Auth test",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");
      const mounted = alice.client.mount(allIssuesView);
      await app.settle();

      alice.network.delayMutations();
      allowWrites = false;
      const receipt = alice.a.issues.archiveWithCustomAffects({ id: "i-1" });
      await receipt.applied;

      expect(alice.pending.field(issues, "i-1", "status")).toBe(true);
      expect(alice.pending.field(issues, "i-1", "done")).toBe(true);
      expect(alice.pending.field(issues, "i-1", "title")).toBe(false);

      alice.network.releaseMutations();
      await expect(receipt.settled).rejects.toThrow(/Unauthorized/i);
      await app.settle();

      expect(receipt.phase()).toBe("rejected");
      expect(alice.pending.field(issues, "i-1", "status")).toBe(false);
      const authEntry = mounted.rows.get("i-1");
      expect(authEntry && AsyncResult.isFailure(authEntry)).toBe(true);
      const authConfirmed = authEntry ? Option.getOrUndefined(AsyncResult.value(authEntry)) : undefined;
      expect(authConfirmed?.status).toBe("todo");

      mounted.dispose();
    } finally {
      await app.dispose({ assertClean: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Fine-grained SubmissionTracker invariants
// ---------------------------------------------------------------------------

describe("Follow-up 6 §4: SubmissionTracker fine-grained invariants", () => {
  it("keeps pending.field true across overlapping writes until BOTH settle, and prevents late failure from clobbering newer success", async () => {
    const { db, issues, allIssuesView } = createPulseFixtureSchema();
    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      initialData: {
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            title: "Initial",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");
      const rowStatus = alice.row(issues, "i-1");

      let rejectFirst!: (err: Error) => void;
      let resolveSecond!: () => void;

      const p1 = new Promise<void>((_, rej) => {
        rejectFirst = rej;
      });
      const p2 = new Promise<void>((res) => {
        resolveSecond = res;
      });

      const sub1 = alice.tracker.track(
        {
          action: "issues.rename",
          params: { id: "i-1" },
          targets: [affectsTarget.field(issues, "i-1", "title")],
        },
        () => p1,
      );

      const sub2 = alice.tracker.track(
        {
          action: "issues.rename",
          params: { id: "i-1" },
          targets: [affectsTarget.field(issues, "i-1", "title")],
        },
        () => p2,
      );

      // Both overlapping writes active on (issues, i-1, title)
      expect(alice.pending.any()).toBe(true);
      expect(alice.pending.field(issues, "i-1", "title")).toBe(true);
      expect(alice.pending.field(issues, "i-1", "status")).toBe(false);
      expect(alice.pending.action("issues.rename", { id: "i-1" })).toBe(true);
      expect(rowStatus.pending("title")).toBe(true);

      // Newer submission #2 succeeds FIRST!
      resolveSecond();
      await sub2.settled;

      // Submission #1 is still in flight -> pending.field MUST remain true!
      expect(sub2.phase()).toBe("reconciled");
      expect(alice.pending.field(issues, "i-1", "title")).toBe(true);
      expect(rowStatus.pending("title")).toBe(true);
      expect(rowStatus.error("title")).toBeUndefined();

      // Now older submission #1 fails LATE!
      const lateErr = new Error("stale network failure from sub #1");
      rejectFirst(lateErr);
      await expect(sub1.settled).rejects.toThrow("stale network failure from sub #1");

      // Both terminal -> pending.field is NOW false!
      expect(alice.pending.field(issues, "i-1", "title")).toBe(false);
      expect(alice.pending.any()).toBe(false);
      expect(rowStatus.pending("title")).toBe(false);

      // CRITICAL INVARIANT: Late failure from sub #1 MUST NOT overwrite newer success from sub #2!
      expect(alice.submissions.forField(issues, "i-1", "title")?.id).toBe(sub2.id);
      expect(alice.submissions.forField(issues, "i-1", "title")?.phase()).toBe("reconciled");
      expect(rowStatus.error("title")).toBeUndefined();
      expect(rowStatus.conflict("title")).toBeUndefined();

      // Caller #1's own receipt still reflects its failure accurately
      expect(sub1.phase()).toBe("rejected");
      expect(sub1.error()).toBe(lateErr);
    } finally {
      await app.dispose({ assertClean: true });
    }
  });

  it("rejected batch removes ONLY its own memberships without clearing unrelated or overlapping pending fields", async () => {
    const { db, issues, projects, allIssuesView } = createPulseFixtureSchema();
    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      initialData: {
        projects: [{ id: "shared-1", name: "Core", color: "#fff" }],
        issues: [
          {
            id: "shared-1",
            projectId: "shared-1",
            title: "Issue Shared ID",
            status: "todo",
            done: false,
            version: 1,
          },
          {
            id: "i-2",
            projectId: "shared-1",
            title: "Second",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");

      let rejectBatch!: (err: Error) => void;
      let resolveOther!: () => void;

      const batchReceipt = alice.tracker.track(
        {
          action: "issues.bulkEdit",
          targets: [
            affectsTarget.field(issues, "shared-1", "title"),
            affectsTarget.field(issues, "i-2", "status"),
          ],
        },
        () =>
          new Promise<void>((_, rej) => {
            rejectBatch = rej;
          }),
      );

      const otherReceipt = alice.tracker.track(
        {
          action: "issues.rename",
          targets: [
            affectsTarget.field(issues, "shared-1", "title"),
            affectsTarget.field(projects, "shared-1", "name"),
          ],
        },
        () =>
          new Promise<void>((res) => {
            resolveOther = res;
          }),
      );

      // Identical row ID "shared-1" across two tables stays cleanly isolated per table!
      expect(alice.pending.field(issues, "shared-1", "title")).toBe(true);
      expect(alice.pending.field(projects, "shared-1", "title")).toBe(false);
      expect(alice.pending.field(projects, "shared-1", "name")).toBe(true);
      expect(alice.pending.field(issues, "i-2", "status")).toBe(true);

      // Reject the batch
      rejectBatch(new Error("batch validation failed"));
      await expect(batchReceipt.settled).rejects.toThrow("batch validation failed");

      // Batch's exclusive field (i-2.status) cleared, while otherReceipt's shared & exclusive fields remain pending!
      expect(alice.pending.field(issues, "i-2", "status")).toBe(false);
      expect(alice.pending.field(issues, "shared-1", "title")).toBe(true);
      expect(alice.pending.field(projects, "shared-1", "name")).toBe(true);

      resolveOther();
      await otherReceipt.settled;
      expect(alice.pending.any()).toBe(false);
    } finally {
      await app.dispose({ assertClean: true });
    }
  });

  it("distinguishes offline queued phase from server persistence, separates pending.view from initial load, enforces maxHistory, and resets cleanly on session:reset", async () => {
    const { db, issues, allIssuesView } = createPulseFixtureSchema();
    const commands = defineCommands(db, ({ a, action }) => ({
      issues: {
        setDone: action({
          input: SetDoneInput,
          run: ({ id, done }) =>
            a.issues.patch({
              id,
              changes: { done, status: done ? "done" : "in_progress" },
            }),
        }),
      },
    }));

    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      commands,
      tracker: { maxHistory: 4 },
      initialData: {
        issues: [
          {
            id: "i-42",
            projectId: "p-core",
            title: "Fix login",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");

      // Cold mount: view is loading, NOT pending a mutation!
      const mounted = alice.client.mount(allIssuesView);
      expect(mounted.loading()).toBe(true);
      expect(alice.pending.view(mounted)).toBe(false);
      await app.settle();
      expect(mounted.loading()).toBe(false);

      // Disconnect -> offline write is "queued", NEVER "persisted" or "reconciled"!
      alice.network.disconnect();
      const edit = alice.a.issues.setDone({ id: "i-42", done: true });
      await edit.applied;

      expect(edit.phase()).toBe("queued");
      expect(alice.pending.field(issues, "i-42", "status")).toBe(true);
      expect(alice.pending.field(issues, "i-42", "done")).toBe(true);
      expect(alice.pending.field(issues, "i-42", "title")).toBe(false);
      expect(alice.pending.view(mounted)).toBe(true);
      expect(alice.submissions.latest("issues.setDone", { id: "i-42" })?.id).toBe(edit.id);

      // Verify persisted promise does NOT resolve while offline
      const raced = await Promise.race([
        edit.persisted.then(() => "persisted"),
        new Promise<string>((r) => setTimeout(() => r("still-queued"), 20)),
      ]);
      expect(raced).toBe("still-queued");

      // Reconnect & settle -> transitions to reconciled!
      alice.network.reconnect();
      await app.settle();
      await edit.settled;

      expect(edit.phase()).toBe("reconciled");
      expect(alice.pending.any()).toBe(false);
      expect(alice.pending.view(mounted)).toBe(false);

      // Bounded history cap (maxHistory: 4)
      for (let i = 0; i < 6; i++) {
        const r = alice.a.issues.patch({ id: "i-42", changes: { title: `Title ${i}` } });
        await r.settled;
      }
      expect(alice.submissions.all().length).toBeLessThanOrEqual(4);

      // Session reset clears stale diagnostics while preserving caller receipts
      const failedBeforeReset = alice.a.issues.patch({
        id: "i-42",
        changes: { done: false, status: "done" }, // breaks invariant -> rejected
      });
      await expect(failedBeforeReset.settled).rejects.toThrow();
      expect(alice.row(issues, "i-42").error("status")).toBeDefined();

      const prevGen = alice.tracker.sessionGeneration;
      alice.client.resetSession();
      expect(alice.tracker.sessionGeneration).toBe(prevGen + 1);
      expect(alice.row(issues, "i-42").error("status")).toBeUndefined();
      expect(alice.submissions.all().length).toBe(0);
      // Caller's own receipt still intact!
      expect(failedBeforeReset.phase()).toBe("rejected");
      expect(failedBeforeReset.error()).toBeDefined();

      mounted.dispose();
    } finally {
      await app.dispose({ assertClean: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Multi-client versioned conflict test (Alice vs Bob)
// ---------------------------------------------------------------------------

describe("Follow-up 6 §8: Multi-client versioned conflict & field attribution", () => {
  it("produces 1 IvmConflictError, preserves committed data, and attributes conflict('title') accurately", async () => {
    const { db, issues, allIssuesView } = createPulseFixtureSchema();
    const commands = defineCommands(db, ({ a, action }) => ({
      issues: {
        rename: action({
          input: RenameIssueInput,
          run: ({ id, title }) => a.issues.patch({ id, changes: { title } }),
        }),
      },
    }));

    const app = createMultiClientTestApp({
      db,
      views: [allIssuesView],
      commands,
      initialData: {
        issues: [
          {
            id: "i-1",
            projectId: "p-core",
            title: "Base Title",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");
      const bob = app.client("bob");

      const aliceView = alice.client.mount(allIssuesView);
      const bobView = bob.client.mount(allIssuesView);
      await app.settle();

      // Both Alice and Bob observe the exact same base version (v1)
      expect(aliceView.value("i-1")?.version).toBe(1);
      expect(bobView.value("i-1")?.version).toBe(1);

      // Delay both outbound writes before either hits the server
      alice.network.delayMutations();
      bob.network.delayMutations();

      const aliceEdit = alice.a.issues.rename({ id: "i-1", title: "Alice Wins" });
      const bobEdit = bob.a.issues.rename({ id: "i-1", title: "Bob Stale Edit" });
      await Promise.all([aliceEdit.applied, bobEdit.applied]);

      // Give microtask for TanStack DB mutation handlers to emit outbound mutate frames into the delay gates
      await new Promise((r) => setTimeout(r, 10));
      expect(alice.network.delayedCount()).toBe(1);
      expect(bob.network.delayedCount()).toBe(1);

      // Commit Alice first
      alice.network.releaseMutations();
      await aliceEdit.settled;
      await app.settle();

      expect(aliceEdit.phase()).toBe("reconciled");
      expect(aliceView.value("i-1")?.title).toBe("Alice Wins");
      expect(aliceView.value("i-1")?.version).toBe(2);

      // Release Bob's stale write (baseVersion: 1 vs server version: 2)
      bob.network.releaseMutations();
      let bobErr: unknown;
      try {
        await bobEdit.settled;
      } catch (err) {
        bobErr = err;
      }
      await app.settle();

      // Exactly 1 IvmConflictError on Bob
      expect(isIvmConflictError(bobErr)).toBe(true);
      expect(bobEdit.phase()).toBe("conflicted");
      expect(isIvmConflictError(bobEdit.conflict())).toBe(true);

      // Committed data preserved across both clients (Bob's Entry holds the conflict
      // Failure alongside previousSuccess containing Alice's committed row!)
      expect(aliceView.value("i-1")?.title).toBe("Alice Wins");
      const bobEntry = bobView.rows.get("i-1");
      expect(bobEntry && AsyncResult.isFailure(bobEntry)).toBe(true);
      const bobCommitted = bobEntry ? Option.getOrUndefined(AsyncResult.value(bobEntry)) : undefined;
      expect(bobCommitted?.title).toBe("Alice Wins");
      expect(bobCommitted?.version).toBe(2);

      // Fine-grained field conflict attribution on Bob
      const bobRow = createRowStatusSelectors(bob.tracker, issues, "i-1");
      expect(bobRow.pending("title")).toBe(false);
      expect(isIvmConflictError(bobRow.conflict("title"))).toBe(true);
      expect(bobRow.conflict("status")).toBeUndefined();
      expect(bobRow.error("status")).toBeUndefined();

      aliceView.dispose();
      bobView.dispose();
    } finally {
      await app.dispose({ assertClean: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Unified Route Requirement Contracts (routeFragment, route(path), modifiers)
// ---------------------------------------------------------------------------

describe("Follow-up 6 §3: Unified route requirement contracts", () => {
  it("infers literal :params, rejects contradictory modifiers, and omits preloadOnly from page views", async () => {
    const { projectByIdView, projectIssuesView, issueDetailView } = createPulseFixtureSchema();

    // Contradictory modifiers rejected at definition time
    expect(() => routeView(projectByIdView).required().preloadOnly()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).preloadOnly().required()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).defer().preloadOnly()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).preloadOnly().defer()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).static().retain(5000)).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).retain(5000).static()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).required().defer()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).required().lazy()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).live().static()).toThrow(RouteContractError);
    expect(() => routeView(projectByIdView).retain(0)).toThrow(RouteContractError);

    // Valid orthogonal combinations work cleanly and immutably
    const baseReq = routeView(projectByIdView);
    const reqStatic = baseReq.required().static();
    expect(baseReq.modifiers.availability).toBe("optional");
    expect(reqStatic.modifiers).toEqual({
      availability: "required",
      scheduling: "eager",
      freshness: "static",
    });

    // Literal `:param` inference on `route(path)`
    const sharedDetail = route("/projects/:projectId/issues/:issueId")
      .id("issueDetail")
      .views(({ params }) => {
        const pid: string = params.projectId;
        const iid: string = params.issueId;
        if (false as boolean) {
          // @ts-expect-error nonexistent route param
          void params.nonExistentParam;
        }
        return {
          issue: routeView(issueDetailView, { projectId: pid, issueId: iid }).required(),
          warmSiblings: routeView(projectIssuesView, { projectId: pid }).preloadOnly(),
        };
      });

    // Shared route stays browser-free and untouched when `.withSurface(...)` attaches a renderer
    expect(sharedDetail.hasSurface).toBe(false);
    const clientDetail = sharedDetail.withSurface(({ views, params }) => {
      if (false as boolean) {
        // @ts-expect-error preloadOnly view is omitted from page views
        void views.warmSiblings;
      }
      return {
        issueId: params.issueId,
        hasIssue: "issue" in views,
        hasWarmSiblings: "warmSiblings" in views,
      };
    });
    expect(sharedDetail.hasSurface).toBe(false);
    expect(clientDetail.hasSurface).toBe(true);

    // Compiles cleanly to UIVM RouteDef + Surface
    const routeDef = clientDetail.toRouteDef();
    expect(routeDef.id).toBe("issueDetail");
    expect(routeDef.path).toBe("/projects/:projectId/issues/:issueId");
    expect(routeDef.surface).toBeDefined();
    expect("warmSiblings" in (routeDef.surface as any).requires.views).toBe(false);
    expect("issue" in (routeDef.surface as any).requires.views).toBe(true);
  });

  it("rejects conflicting view and action aliases across fragments", () => {
    const { db, projectByIdView, projectIssuesView } = createPulseFixtureSchema();
    const cmds = defineCommands(db);

    const fragA = routeFragment({
      id: "fragA",
      views: ({ params }) => ({
        project: routeView(projectByIdView, { projectId: params.projectId }),
      }),
      actions: ({ params }) => ({
        remove: cmds.projects.delete.with({ id: params.projectId }),
      }),
    });

    const fragB = routeFragment({
      id: "fragB",
      views: ({ params }) => ({
        project: routeView(projectIssuesView, { projectId: params.projectId }),
      }),
    });

    const fragC = routeFragment({
      id: "fragC",
      actions: ({ params }) => ({
        remove: cmds.issues.delete.with({ id: params.projectId }),
      }),
    });

    expect(() => route("/projects/:projectId").use(fragA).use(fragB)).toThrow(RouteContractError);
    expect(() => route("/projects/:projectId").use(fragA).use(fragC)).toThrow(RouteContractError);
  });

  it("runs independent fragments concurrently, stages dependent fragments, rejects cycles, and cancels superseded work", async () => {
    const events: string[] = [];

    // Independent fragments A and B run concurrently!
    let resolveA!: () => void;
    let resolveB!: () => void;
    let aStarted = false;
    let bStarted = false;

    const fragA = routeFragment({
      id: "workspace",
      resolve: async ({ params }) => {
        aStarted = true;
        events.push(`start:workspace:${params.projectId}`);
        await new Promise<void>((r) => {
          resolveA = r;
        });
        events.push("end:workspace");
        return { workspaceId: `ws_${params.projectId}` };
      },
    });

    const fragB = routeFragment({
      id: "featureFlags",
      resolve: async () => {
        bStarted = true;
        events.push("start:featureFlags");
        await new Promise<void>((r) => {
          resolveB = r;
        });
        events.push("end:featureFlags");
        return { darkMode: true };
      },
    });

    const fragC = routeFragment({
      id: "permissions",
      dependsOn: [fragA],
      resolve: async ({ deps }) => {
        const ws = deps.workspace?.workspaceId;
        events.push(`start:permissions:${String(ws)}`);
        return { canEdit: ws === "ws_p-core" };
      },
    });

    const runPromise = resolveRouteFragments([fragA, fragB, fragC], {
      params: { projectId: "p-core" },
    });

    // Wait one tick: BOTH independent fragments started concurrently BEFORE either resolved!
    await Promise.resolve();
    await Promise.resolve();
    expect(aStarted).toBe(true);
    expect(bStarted).toBe(true);
    // Dependent fragment C has NOT started yet!
    expect(events.some((e) => e.startsWith("start:permissions"))).toBe(false);

    // Resolve A (while B is still pending) -> C can immediately run without waiting for B!
    resolveA();
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toContain("start:permissions:ws_p-core");

    // Resolve B
    resolveB();
    const res = await runPromise;
    expect(res.resolved).toEqual({
      workspaceId: "ws_p-core",
      darkMode: true,
      canEdit: true,
    });
    expect(res.stages).toEqual([["workspace", "featureFlags"], ["permissions"]]);

    // Cycle detection (A <-> B)
    const cyclicA: any = {
      ...routeFragment({ id: "cycleA" }),
      dependsOn: [],
    };
    const cyclicB: any = {
      ...routeFragment({ id: "cycleB" }),
      dependsOn: [cyclicA],
    };
    cyclicA.dependsOn = [cyclicB];

    let cycleErr: unknown;
    try {
      planFragmentDag([cyclicA]);
    } catch (err) {
      cycleErr = err;
    }
    expect(cycleErr).toBeInstanceOf(RouteContractError);
    expect((cycleErr as RouteContractError).code).toBe("DEPENDENCY_CYCLE");

    // Superseded work cancellation
    const runner = createRouteStageRunner();
    let firstAborted = false;
    let finishFirst!: () => void;

    const firstRun = runner.run(
      (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => {
            firstAborted = true;
          });
          finishFirst = () => resolve("stale-first");
        }),
    );

    const secondRun = runner.run(async () => "fresh-second");
    expect(firstAborted).toBe(true);

    finishFirst();
    const [r1, r2] = await Promise.all([firstRun, secondRun]);
    expect(r1).toEqual({ superseded: true });
    expect(r2).toEqual({ superseded: false, value: "fresh-second" });
  });

  it("returns 404 before SSR headers when .required() data is missing or belongs to another project, and keeps Settings free of issue-list subscriptions", async () => {
    const { db, projectByIdView, projectIssuesView, issueDetailView, filters } =
      createPulseFixtureSchema();
    const cmds = defineCommands(db);

    const projectContext = routeFragment({
      id: "projectContext",
      views: ({ params }) => ({
        project: routeView(projectByIdView, { projectId: params.projectId }).required(),
      }),
    });

    const settingsRoute = route("/projects/:projectId/settings")
      .id("settings")
      .use(projectContext)
      .surface(({ views, params }) => ({
        page: "settings",
        projectId: params.projectId,
        projectName: () => views.project.first()?.name,
      }));

    const boardRoute = route("/projects/:projectId/issues")
      .id("board")
      .use(projectContext)
      .views(({ params }) => ({
        issues: routeView(projectIssuesView, { projectId: params.projectId })
          .live()
          .retain(15_000),
      }))
      .state({ filters })
      .actions(() => ({
        remove: cmds.issues.delete,
      }));

    const detailRoute = route("/projects/:projectId/issues/:issueId")
      .id("detail")
      .use(projectContext)
      .views(({ params }) => ({
        issue: routeView(issueDetailView, {
          projectId: params.projectId,
          issueId: params.issueId,
        }).required(),
        siblings: routeView(projectIssuesView, { projectId: params.projectId }).defer(),
      }))
      .actions(({ params }) => ({
        remove: cmds.issues.delete.with({ id: params.issueId }),
      }));

    const contractRouter = defineContractRouter({
      routes: [settingsRoute, boardRoute, detailRoute],
    });

    const server = createServer({
      tables: db,
      views: [projectByIdView, projectIssuesView, issueDetailView],
      initialData: {
        projects: [
          { id: "p-core", name: "Core Platform", color: "#6366f1" },
          { id: "p-other", name: "Other Project", color: "#10b981" },
        ],
        issues: [
          {
            id: "i-42",
            projectId: "p-core",
            title: "Fix login",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      // 1. Valid detail URL -> 200 OK with dehydrated required data (deferred siblings NOT blocking SSR!)
      const okRes = await contractRouter.resolve(server, "/projects/p-core/issues/i-42");
      expect(okRes.kind).toBe("ok");
      if (okRes.kind === "ok") {
        expect(okRes.status).toBe(200);
        expect(okRes.snapshot.tables.projects).toHaveLength(1);
        expect(okRes.snapshot.tables.issues).toHaveLength(1);
        expect(okRes.deferredViews).toEqual(["siblings"]);
      }

      // 2. Non-existent issue -> 404 BEFORE SSR headers!
      const missingIssue = await contractRouter.resolve(
        server,
        "/projects/p-core/issues/i-missing",
      );
      expect(missingIssue.kind).toBe("notFound");
      if (missingIssue.kind === "notFound") {
        expect(missingIssue.status).toBe(404);
        expect(missingIssue.missingAlias).toBe("issue");
      }

      // 3. Cross-project URL (/projects/p-other/issues/i-42) -> 404! Issue from p-core cannot render under p-other!
      const wrongProject = await contractRouter.resolve(
        server,
        "/projects/p-other/issues/i-42",
      );
      expect(wrongProject.kind).toBe("notFound");
      if (wrongProject.kind === "notFound") {
        expect(wrongProject.status).toBe(404);
        expect(wrongProject.missingAlias).toBe("issue");
      }

      // 4. Non-existent project on Settings -> 404 from projectContext!
      const missingProject = await contractRouter.resolve(server, "/projects/p-nope/settings");
      expect(missingProject.kind).toBe("notFound");
      if (missingProject.kind === "notFound") {
        expect(missingProject.status).toBe(404);
        expect(missingProject.missingAlias).toBe("project");
      }

      // 5. Settings route has ZERO issue-list views in its compiled RouteDef
      const settingsDef = settingsRoute.toRouteDef();
      expect((settingsDef.views ?? []).map((v) => v.name)).toEqual(["projectById"]);
    } finally {
      server.close();
    }

    // 6. Live client mount of Settings acquires ZERO issue-list subscriptions on server!
    const app = createMultiClientTestApp({
      db,
      views: [projectByIdView, projectIssuesView, issueDetailView],
      initialData: {
        projects: [{ id: "p-core", name: "Core Platform", color: "#6366f1" }],
        issues: [
          {
            id: "i-42",
            projectId: "p-core",
            title: "Fix login",
            status: "todo",
            done: false,
            version: 1,
          },
        ],
      },
    });

    try {
      const alice = app.client("alice");
      const mountedSettings = await contractRouter.mount(
        alice.client,
        "/projects/p-core/settings",
      );
      await app.settle();

      const activeServerViews = app.server.inspect().activeCuts.map((c) => c.view);
      expect(activeServerViews).toEqual(["projectById"]);
      expect(activeServerViews).not.toContain("projectIssues");
      expect((mountedSettings.rendered as any).projectName()).toBe("Core Platform");

      mountedSettings.dispose();
      await app.settle();
      expect(app.server.stats().activeCuts).toBe(0);

      // 7. Static view releases live subscription after initial readiness; retain(ms) parks on unmount!
      const staticAndRetainRoute = route("/projects/:projectId/overview").views(({ params }) => ({
        projectStatic: routeView(projectByIdView, { projectId: params.projectId }).static(),
        issuesRetained: routeView(projectIssuesView, { projectId: params.projectId })
          .live()
          .retain(20_000),
      }));

      const mountedOverview = await staticAndRetainRoute.mount(
        alice.client,
        "/projects/p-core/overview",
      );
      await app.settle();

      // Static cut auto-disposed once loaded; only retained live view stays active!
      const afterLoadViews = app.server.inspect().activeCuts.map((c) => c.view);
      expect(afterLoadViews).toEqual(["projectIssues"]);

      // On unmount, `retain(20_000)` parks the view into client BFCache!
      mountedOverview.dispose();
      expect(alice.client.inspect().preloadCount).toBe(1);

      // Session reset immediately evicts parked cuts (never crosses sessions!)
      alice.client.resetSession();
      await app.settle();
      expect(alice.client.inspect().preloadCount).toBe(0);
      expect(app.server.stats().activeCuts).toBe(0);
    } finally {
      await app.dispose({ assertClean: true });
    }
  });

  it("classifyRequiredView distinguishes pending vs ready vs empty vs denied vs failure", () => {
    const makeFakeMounted = (opts: {
      loading: boolean;
      entry?: any;
      values?: any[];
    }): any => ({
      view: { name: "issueDetail" },
      loading: () => opts.loading,
      one: () => opts.entry,
      values: () => opts.values ?? [],
    });

    expect(classifyRequiredView(makeFakeMounted({ loading: true }))).toEqual({
      status: "pending",
    });

    expect(
      classifyRequiredView(
        makeFakeMounted({
          loading: false,
          entry: AsyncResult.success({ id: "i-1", title: "Hello" }),
        }),
      ),
    ).toEqual({
      status: "ready",
      value: { id: "i-1", title: "Hello" },
    });

    expect(
      classifyRequiredView(makeFakeMounted({ loading: false }), { alias: "issue" }),
    ).toEqual({
      status: "empty",
      alias: "issue",
      view: "issueDetail",
    });

    const authErr = new IvmAuthError({ message: "Forbidden" });
    expect(
      classifyRequiredView(
        makeFakeMounted({
          loading: false,
          entry: AsyncResult.failure(Cause.fail(authErr), {
            previousSuccess: Option.none(),
            waiting: false,
          }),
        }),
        { alias: "issue" },
      ),
    ).toEqual({
      status: "denied",
      error: authErr,
      alias: "issue",
      view: "issueDetail",
    });

    const boom = new Error("DB timeout");
    expect(
      classifyRequiredView(
        makeFakeMounted({
          loading: false,
          entry: AsyncResult.failure(Cause.fail(boom), {
            previousSuccess: Option.none(),
            waiting: false,
          }),
        }),
        { alias: "issue" },
      ),
    ).toEqual({
      status: "failure",
      error: boom,
      alias: "issue",
      view: "issueDetail",
    });
  });
});
