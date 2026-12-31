import { beforeEach, describe, expect, it, vi } from "vitest";
import { IvmAuthError, Schema } from "@doeixd/uivm-core";
import {
  createMemoryHarness,
  createOfflineTransport,
  defineAction,
  defineDerivedView,
  defineView,
  eq,
  implementAction,
  localSingleton,
  table,
} from "@doeixd/uivm-planner";
import { profileTrace } from "@doeixd/uivm-planner/compiler";
import {
  createDevtoolsRecorder,
  h,
  mount,
  trackFieldReads,
  withDevtools,
} from "../src/index.js";
import {
  createTraceRecorder,
  createViteDevtoolsAdapter,
  explainClientState,
  inspectDomNode,
  mountDevtools,
  redactTraceValue,
  registerDomAttribution,
  type DevtoolsClientEvent,
  type DevtoolsClientLike,
  type DevtoolsInspectSnapshot,
  type TraceBatch,
  type TraceEvent,
} from "../src/devtools.js";

function createMockClient(initialSnapshot?: Partial<DevtoolsInspectSnapshot>) {
  const listeners = new Set<(event: DevtoolsClientEvent) => void>();
  let inspectCount = 0;

  const baseSnapshot: DevtoolsInspectSnapshot = {
    lastWatermark: 0n,
    status: {
      online: true,
      queuedMutations: 0,
      pendingMutations: 0,
      activeCuts: 0,
      watermark: 0n,
    },
    activeCuts: [],
    derivedViews: [],
    pendingMutations: [],
    localTables: {},
    localTableDetails: [],
    preloadCount: 0,
    ...initialSnapshot,
  };

  let currentSnapshot = baseSnapshot;

  const client: DevtoolsClientLike & {
    emit(ev: DevtoolsClientEvent): void;
    setSnapshot(next: Partial<DevtoolsInspectSnapshot>): void;
    getInspectCount(): number;
    listenerCount(): number;
  } = {
    inspect() {
      inspectCount++;
      return currentSnapshot;
    },
    subscribeEvents(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(ev) {
      for (const l of [...listeners]) l(ev);
    },
    setSnapshot(next) {
      currentSnapshot = { ...currentSnapshot, ...next };
    },
    getInspectCount: () => inspectCount,
    listenerCount: () => listeners.size,
  };

  return client;
}

let root: HTMLDivElement;
beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
});

describe("TraceEvent v1 protocol, ring buffer, redaction, and session reset (§7 & §9)", () => {
  it("enforces both maxEvents and maxBytes caps and reports gaps in getEventsSince & subscribeFrom", () => {
    const client = createMockClient();

    // 1. Count cap (`maxEvents: 3`) + gap detection
    const countRecorder = createTraceRecorder(client, { maxEvents: 3, maxBytes: 100_000 });
    const startCursor = countRecorder.cursor();
    expect(startCursor).toEqual({ generation: 1, seq: 0 });

    const batches: TraceBatch[] = [];
    const unsubStream = countRecorder.subscribeFrom(startCursor, (batch) => batches.push(batch));

    for (let i = 1; i <= 5; i++) {
      client.emit({
        type: "cut:frame",
        cutId: "c1",
        view: "projectIssues",
        watermark: BigInt(i),
        deltaCount: i,
      });
    }

    // Live subscriber saw all 5 events incrementally with no gap
    const streamedSeqs = batches.flatMap((b) => b.events.map((e) => e.seq));
    expect(streamedSeqs).toEqual([1, 2, 3, 4, 5]);
    expect(batches.every((b) => !b.gap)).toBe(true);

    // Ring buffer retained only the newest 3 events (seqs 3, 4, 5)
    expect(countRecorder.stats().count).toBe(3);
    expect(countRecorder.stats().droppedCount).toBe(2);

    // A stale cursor at seq 0 detects gap=true and droppedCount=2
    const staleBatch = countRecorder.getEventsSince(startCursor);
    expect(staleBatch.gap).toBe(true);
    expect(staleBatch.droppedCount).toBe(2);
    expect(staleBatch.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(staleBatch.nextCursor).toEqual({ generation: 1, seq: 5 });

    // A cursor right at the boundary (seq 2 -> next expected is 3) has no gap
    const boundaryBatch = countRecorder.getEventsSince({ generation: 1, seq: 2 });
    expect(boundaryBatch.gap).toBe(false);
    expect(boundaryBatch.droppedCount).toBe(0);
    expect(boundaryBatch.events.map((e) => e.seq)).toEqual([3, 4, 5]);

    // A late subscriber starting from stale cursor receives the initial gap notification immediately
    const lateBatches: TraceBatch[] = [];
    const unsubLate = countRecorder.subscribeFrom(startCursor, (b) => lateBatches.push(b));
    expect(lateBatches.length).toBe(1);
    expect(lateBatches[0]!.gap).toBe(true);
    expect(lateBatches[0]!.droppedCount).toBe(2);

    unsubLate();
    unsubStream();
    countRecorder.dispose();

    // 2. Byte cap (`maxBytes: 700`) even when `maxEvents` is large
    const byteRecorder = createTraceRecorder(client, { maxEvents: 100, maxBytes: 700 });
    for (let i = 1; i <= 15; i++) {
      byteRecorder.record({
        definitionId: "projectIssues",
        instanceId: `cut-${i}`,
        kind: "delta",
        rowsIn: i,
        rowsOut: i,
        meta: { note: `batch-update-${i}-payload` },
      });
    }
    const stats = byteRecorder.stats();
    expect(stats.bytes).toBeLessThanOrEqual(700);
    expect(stats.count).toBeGreaterThan(0);
    expect(stats.count).toBeLessThan(15);
    expect(stats.droppedCount).toBeGreaterThan(0);

    const gapCheck = byteRecorder.getEventsSince({ generation: 1, seq: 0 });
    expect(gapCheck.gap).toBe(true);
    expect(gapCheck.droppedCount).toBe(stats.droppedCount);

    byteRecorder.dispose();
  });

  it("correlates clientSeq across write -> send -> ack/reject with shared traceId and parentIds", () => {
    let t = 100;
    const client = createMockClient();
    const recorder = createTraceRecorder(client, { now: () => (t += 12) });

    client.emit({
      type: "mutation:write",
      clientSeq: 7,
      table: "issues",
      op: "update",
      key: "iss-1",
    });
    client.emit({
      type: "mutation:send",
      clientSeq: 7,
      table: "issues",
      op: "update",
      key: "iss-1",
    });
    client.emit({
      type: "mutation:ack",
      clientSeq: 7,
      table: "issues",
      op: "update",
      key: "iss-1",
      ok: true,
      watermark: 4n,
    });
    client.emit({
      type: "mutation:send",
      clientSeq: 8,
      table: "issues",
      op: "update",
      key: "iss-2",
    });
    client.emit({
      type: "mutation:ack",
      clientSeq: 8,
      table: "issues",
      op: "update",
      key: "iss-2",
      ok: false,
      conflict: true,
      errorTag: "IvmConflictError",
      watermark: 4n,
    });

    const { events } = recorder.getEventsSince(0);
    expect(events.map((e) => e.kind)).toEqual(["write", "send", "ack", "send", "reject"]);

    const [writeEv, sendEv, ackEv, send2Ev, rejectEv] = events;
    expect(sendEv!.traceId).toBe(writeEv!.traceId);
    expect(sendEv!.parentIds).toEqual([writeEv!.eventId]);
    expect(ackEv!.traceId).toBe(writeEv!.traceId);
    expect(ackEv!.parentIds).toEqual([sendEv!.eventId]);
    expect(ackEv!.origin).toBe("server");
    expect(ackEv!.durationMs).toBeGreaterThan(0);

    expect(rejectEv!.traceId).toBe(send2Ev!.traceId);
    expect(rejectEv!.parentIds).toEqual([send2Ev!.eventId]);
    expect(rejectEv!.kind).toBe("reject");

    recorder.dispose();
  });

  it("redacts sensitive keys, inline credentials, circular refs, long strings, and NEVER invokes getters", () => {
    let getterCalls = 0;
    const circular: Record<string, unknown> = {
      okField: "visible",
      author: "alice",
      authorId: "u-1",
      longText: "x".repeat(400),
      password: "hunter2-password-val",
      passwd: "passwd-val",
      token: "tok-secret-val",
      cookie: "sid=cookie-val",
      "set-cookie": "sid=set-cookie-val",
      authorization: "Bearer jwt-bearer-secret",
      secret: "top-secret-val",
      sessionId: "sess-999-val",
      apiKey: "ak_live_12345",
      ssn: "123-45-6789",
      creditCard: "4111-1111",
      rawSql: "SELECT * FROM secrets",
      sql: "DROP TABLE users",
      privateNotes: "ceo-private-note",
      nested: {
        inlineHeader: "Bearer inline-token-xyz",
        privateEmail: "secret@example.com",
      },
    };
    circular.self = circular;
    Object.defineProperty(circular, "lazySampleRows", {
      enumerable: true,
      get() {
        getterCalls++;
        return [{ id: "should-not-read" }];
      },
    });

    const sanitized = redactTraceValue(circular) as Record<string, unknown>;
    expect(getterCalls).toBe(0);
    expect(sanitized.okField).toBe("visible");
    expect(sanitized.author).toBe("alice");
    expect(sanitized.authorId).toBe("u-1");
    expect(sanitized.self).toBe("[Circular]");
    expect(String(sanitized.longText)).toContain("…[truncated]");
    expect(String(sanitized.longText).length).toBeLessThanOrEqual(256);
    expect("lazySampleRows" in sanitized).toBe(false);

    // End-to-end exportRedactedTrace() security check
    const client = createMockClient();
    const recorder = createTraceRecorder(client);
    recorder.startProfiling();

    client.emit({
      type: "cut:params",
      cutId: "c-auth",
      view: "userProfile",
      params: {
        "users.id": ["u1"],
        "users.password": ["hunter2"],
        "users.token": ["tok_abc"],
        "users.cookie": ["sid=1"],
        "users.authorization": ["Bearer secret123"],
        "users.secret": ["s3cr3t"],
        "users.sessionId": ["sess-42"],
        "users.rawSql": ["SELECT * FROM users"],
        "users.privateNotes": ["do not leak"],
      },
    });
    // Also inject sensitive top-level & nested keys on custom trace record
    recorder.record({
      definitionId: "users",
      kind: "write",
      fields: ["id", "title", "password", "privateNotes"],
      meta: {
        password: "pw",
        token: "tk",
        cookie: "ck",
        authorization: "Bearer abc",
        secret: "sec",
        sessionId: "sid",
        rawSql: "SELECT 1",
        privateNotes: "priv",
        safeCount: 3,
      },
    });

    const exported = recorder.exportRedactedTrace();
    const serialized = JSON.stringify(exported);
    const lower = serialized.toLowerCase();

    for (const forbidden of [
      "password",
      "token",
      "cookie",
      "authorization",
      "secret",
      "sessionid",
      "rawsql",
      "privatenotes",
      "hunter2",
      "tok_abc",
      "select * from",
      "do not leak",
    ]) {
      expect(lower).not.toContain(forbidden);
    }

    expect(exported.version).toBe(1);
    expect(exported.events.length).toBe(2);
    expect(exported.events[1]!.fields).toEqual(["id", "title"]);
    expect(exported.events[1]!.meta).toEqual({ safeCount: 3 });

    recorder.dispose();
  });

  it("records cut identity without copying the query plan into history", () => {
    const client = createMockClient();
    const recorder = createTraceRecorder(client);
    const mount = { type: "cut:mount", cutId: "c1", view: "issues", fromPreload: false, plan: { root: "issues" } };
    client.emit(mount);
    const event = recorder.exportRedactedTrace().events[0]!;
    expect(event.meta).toMatchObject({ view: "issues", fromPreload: false });
    expect(event.meta).not.toHaveProperty("plan");
    recorder.dispose();
  });

  it("automatically clears trace history and increments generation on session:reset", () => {
    const client = createMockClient();
    const recorder = createTraceRecorder(client);
    const dt = mountDevtools(client, { target: root, initiallyOpen: true, recorder });

    client.emit({ type: "cut:mount", cutId: "c1", view: "issues", fromPreload: false });
    client.emit({ type: "mutation:send", clientSeq: 1, table: "issues", op: "update", key: "i1" });
    expect(recorder.stats().count).toBe(2);
    expect(recorder.cursor().generation).toBe(1);

    const gapBatches: TraceBatch[] = [];
    const unsub = recorder.subscribeFrom(recorder.cursor(), (b) => gapBatches.push(b));

    client.emit({ type: "session:reset" });

    expect(recorder.stats().count).toBe(0);
    expect(recorder.cursor()).toEqual({ generation: 2, seq: 0 });
    expect(recorder.exportRedactedTrace().events).toEqual([]);
    expect(gapBatches.some((b) => b.gap && b.nextCursor.generation === 2)).toBe(true);

    unsub();
    dt.unmount();
    recorder.dispose();
  });
});

describe("WeakMap DOM Attribution & Interactive Element Picker (§7)", () => {
  it("inspects nested comment badge via WeakMap chain and renders attribution in DevTools picker", () => {
    const client = createMockClient();
    const dt = mountDevtools(client, { target: root, initiallyOpen: true });

    // Build realistic Pulse-like DOM hierarchy
    const pageEl = document.createElement("section");
    pageEl.className = "issues-page";
    const listEl = document.createElement("ul");
    const rowEl = document.createElement("li");
    rowEl.setAttribute("data-key", "issue-42");
    const badgeEl = document.createElement("span");
    badgeEl.className = "comment-badge";
    badgeEl.textContent = "3";

    rowEl.appendChild(badgeEl);
    listEl.appendChild(rowEl);
    pageEl.appendChild(listEl);
    document.body.appendChild(pageEl);

    registerDomAttribution(pageEl, {
      kind: "surface",
      component: "IssuesPage",
      surface: "IssuesSurface",
      view: "projectIssuesView",
      cutId: "cut-proj-1",
      placement: "server",
    });
    registerDomAttribution(listEl, {
      kind: "view",
      view: "filteredIssuesView",
      parentViews: ["projectIssuesView"],
      placement: "split",
    });
    registerDomAttribution(rowEl, {
      kind: "fragment",
      fragment: "IssueRowFragment",
      table: "issues",
      fields: ["id", "title", "status"],
    });
    registerDomAttribution(badgeEl, {
      kind: "binding",
      label: "commentCount badge",
      binding: "comments.keys().length",
      relation: "comments",
      source: { file: "src/client/IssuesPage.ts", line: 84, column: 18 },
    });

    // Direct inspection API check
    const directChain = dt.inspectNode(badgeEl);
    expect(directChain).toBeDefined();
    expect(directChain!.resolved).toMatchObject({
      binding: "comments.keys().length",
      component: "IssuesPage",
      surface: "IssuesSurface",
      view: "filteredIssuesView",
      parentViews: ["projectIssuesView"],
      fragment: "IssueRowFragment",
      cutId: "cut-proj-1",
      table: "issues",
      relation: "comments",
      key: "issue-42",
      placement: "split",
      source: { file: "src/client/IssuesPage.ts", line: 84, column: 18 },
    });
    expect(directChain!.chain.length).toBe(4);
    expect(inspectDomNode(null)).toBeUndefined();

    // Interactive picker flow in mounted overlay
    const pickerBtn = root.querySelector("[data-uivm-dt-picker]") as HTMLButtonElement;
    expect(pickerBtn).not.toBeNull();
    pickerBtn.click();
    expect(pickerBtn.getAttribute("aria-pressed")).toBe("true");

    // Hover highlights badge without mutating app
    badgeEl.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(document.querySelector("[data-uivm-dt-highlight]")).not.toBeNull();

    // Clicking the badge captures attribution, renders panel card, and exits picker mode
    let appClickCount = 0;
    badgeEl.addEventListener("click", () => appClickCount++);
    badgeEl.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(appClickCount).toBe(0); // picker intercepted click cleanly
    expect(pickerBtn.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelector("[data-uivm-dt-highlight]")).toBeNull();

    const inspectorCard = root.querySelector('[data-uivm-dt-inspector="true"]') as HTMLElement;
    expect(inspectorCard).not.toBeNull();
    expect(inspectorCard.textContent).toContain("comments.keys().length");
    expect(inspectorCard.textContent).toContain("IssuesPage");
    expect(inspectorCard.textContent).toContain("filteredIssuesView");
    expect(inspectorCard.textContent).toContain("projectIssuesView");
    expect(inspectorCard.textContent).toContain("IssueRowFragment");
    expect(inspectorCard.textContent).toContain("src/client/IssuesPage.ts:84:18");

    // Profiler button & Export button work cleanly
    const profileBtn = root.querySelector("[data-uivm-dt-profile]") as HTMLButtonElement;
    const exportBtn = root.querySelector("[data-uivm-dt-export]") as HTMLButtonElement;
    profileBtn.click();
    expect(dt.recorder.isProfiling()).toBe(true);
    expect(profileBtn.textContent).toBe("Stop");

    client.emit({ type: "cut:frame", cutId: "cut-proj-1", view: "projectIssuesView", watermark: 2n, deltaCount: 3 });
    exportBtn.click();
    const exported = dt.exportTrace();
    expect(exported.version).toBe(1);
    expect(exported.summary.deltas).toBe(1);
    profileBtn.click();
    expect(dt.recorder.isProfiling()).toBe(false);

    dt.unmount();
    expect(document.querySelector("[data-uivm-dt-highlight]")).toBeNull();
  });
});

describe("explainClientState walkthroughs (§7)", () => {
  const baseCut = {
    cutId: "cut-1",
    view: "projectIssuesView",
    params: { "issues.projectId": ["p1"] },
    watermark: 5n,
    plan: {
      root: "issues",
      placement: "server",
      params: [{ key: "issues.projectId", table: "issues", column: "projectId" }],
      server: { joins: [], includes: [], limit: { count: 100, overscan: 10 } },
      client: { joins: [], includes: [] },
    },
    stats: { active: true, visible: 12, nestedStreams: 0, nestedEntries: 0, mirrorRows: 12 },
  };

  it("explains 'why did this row disappear?' for optimistic filter removal, server rejection rollback, conflict, and unknown", () => {
    const snap: DevtoolsInspectSnapshot = {
      lastWatermark: 5n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 1, watermark: 5n },
      activeCuts: [baseCut],
      derivedViews: [{ name: "filteredIssuesView", kind: "view", sources: ["projectIssuesView"], visible: 5 }],
      pendingMutations: [],
      localTables: {},
      preloadCount: 0,
    };

    // Case A: Server rejection rollback
    const rejectEvents: TraceEvent[] = [
      {
        version: 1,
        generation: 1,
        seq: 1,
        origin: "browser",
        traceId: "tx-1",
        eventId: "ev-1",
        parentIds: [],
        definitionId: "issues",
        instanceId: "iss-9",
        kind: "send",
        meta: { op: "insert", table: "issues", key: "iss-9" },
      },
      {
        version: 1,
        generation: 1,
        seq: 2,
        origin: "server",
        traceId: "tx-1",
        eventId: "ev-2",
        parentIds: ["ev-1"],
        definitionId: "issues",
        instanceId: "iss-9",
        kind: "reject",
        meta: { op: "insert", table: "issues", key: "iss-9", ok: false, errorTag: "IvmAuthError" },
      },
    ];
    const rejectedExplain = explainClientState(snap, rejectEvents, {
      kind: "row-disappeared",
      table: "issues",
      key: "iss-9",
    });
    expect(rejectedExplain.confidence).toBe("observed");
    expect(rejectedExplain.causes).toContain("rejected-rollback");
    expect(rejectedExplain.summary).toContain("rejected");

    // Case B: Optimistic status update + local open filter active (before server ack)
    const pendingSnap: DevtoolsInspectSnapshot = {
      ...snap,
      pendingMutations: [{ clientSeq: 3, table: "issues", op: "update", key: "iss-2" }],
    };
    const updateEvents: TraceEvent[] = [
      {
        version: 1,
        generation: 1,
        seq: 1,
        origin: "browser",
        traceId: "tx-3",
        eventId: "ev-10",
        parentIds: [],
        definitionId: "issues",
        instanceId: "iss-2",
        kind: "send",
        fields: ["status"],
        meta: { op: "update", table: "issues", key: "iss-2" },
      },
    ];
    const filterExplain = explainClientState(pendingSnap, updateEvents, {
      kind: "row-disappeared",
      table: "issues",
      key: "iss-2",
    });
    expect(filterExplain.confidence).toBe("observed");
    expect(filterExplain.causes).toContain("pending-optimistic-write");
    expect(filterExplain.causes).toContain("client-filter-membership");
    expect(filterExplain.summary).toContain("filteredIssuesView");

    // Case C: Unknown (no observed events)
    const unknownExplain = explainClientState(snap, [], {
      kind: "row-disappeared",
      table: "issues",
      key: "iss-404",
    });
    expect(unknownExplain.confidence).toBe("unknown");
    expect(unknownExplain.causes).toContain("unknown-or-outside-trace-window");
  });

  it("explains 'why didn't this update?' for offline queue, unprojected field, disposed view, and outside-window/unknown", () => {
    // Offline queue waiting
    const offlineSnap: DevtoolsInspectSnapshot = {
      lastWatermark: 5n,
      status: { online: false, queuedMutations: 2, pendingMutations: 2, activeCuts: 1, watermark: 5n },
      activeCuts: [baseCut],
      pendingMutations: [{ clientSeq: 1, table: "issues", op: "update", key: "i1" }],
      localTables: {},
      preloadCount: 0,
    };
    const offlineRes = explainClientState(offlineSnap, [], {
      kind: "why-not-updated",
      view: "projectIssuesView",
      key: "i1",
    });
    expect(offlineRes.confidence).toBe("observed");
    expect(offlineRes.causes).toContain("offline-queue-waiting");
    expect(offlineRes.summary).toContain("offline");

    // Field not projected (using own data sampleRows without invoking getters)
    let getterInvoked = 0;
    const projectedCut = {
      ...baseCut,
      sampleRows: [{ id: "i1", title: "Bug" }],
    };
    const projectedSnap: DevtoolsInspectSnapshot = {
      lastWatermark: 5n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 1, watermark: 5n },
      activeCuts: [projectedCut],
      pendingMutations: [],
      localTables: {},
      preloadCount: 0,
    };
    const unprojRes = explainClientState(projectedSnap, [], {
      kind: "why-not-updated",
      view: "projectIssuesView",
      field: "assigneeNotes",
    });
    expect(unprojRes.causes).toContain("field-not-projected");
    expect(unprojRes.summary).toContain("not projected");

    // Getter-only sampleRows is NEVER invoked; reports outside-window-or-unknown without leaking server data
    const lazyCut = { ...baseCut };
    Object.defineProperty(lazyCut, "sampleRows", {
      enumerable: true,
      get() {
        getterInvoked++;
        return [{ id: "i1" }];
      },
    });
    const lazySnap: DevtoolsInspectSnapshot = {
      lastWatermark: 5n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 1, watermark: 5n },
      activeCuts: [lazyCut],
      pendingMutations: [],
      localTables: {},
      preloadCount: 0,
    };
    const unknownRes = explainClientState(lazySnap, [], {
      kind: "why-not-updated",
      view: "projectIssuesView",
      field: "secretField",
    });
    expect(getterInvoked).toBe(0);
    expect(unknownRes.causes).toContain("outside-window-or-unknown");
    expect(unknownRes.unknownReasons.some((r) => r.toLowerCase().includes("limit"))).toBe(true);

    // Disposed / parked view
    const emptySnap: DevtoolsInspectSnapshot = {
      lastWatermark: 5n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 0, watermark: 5n },
      activeCuts: [],
      pendingMutations: [],
      localTables: {},
      preloadCount: 1,
    };
    const disposeEvents: TraceEvent[] = [
      {
        version: 1,
        generation: 1,
        seq: 1,
        origin: "browser",
        traceId: "cut-1",
        eventId: "ev-d1",
        parentIds: [],
        definitionId: "projectIssuesView",
        instanceId: "cut-1",
        kind: "dispose",
        meta: { eventType: "cut:dispose", view: "projectIssuesView" },
      },
    ];
    const disposedRes = explainClientState(emptySnap, disposeEvents, {
      kind: "why-not-updated",
      view: "projectIssuesView",
    });
    expect(disposedRes.causes).toContain("view-disposed-or-parked");
  });

  it("explains 'why did this fetch again?' for preload reuse vs parameter change vs dispose+remount", () => {
    const snap: DevtoolsInspectSnapshot = {
      lastWatermark: 5n,
      status: { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 1, watermark: 5n },
      activeCuts: [baseCut],
      pendingMutations: [],
      localTables: {},
      preloadCount: 0,
    };

    // Preload reuse (no refetch!)
    const preloadEvents: TraceEvent[] = [
      {
        version: 1,
        generation: 1,
        seq: 1,
        origin: "browser",
        traceId: "cut-p1",
        eventId: "ev-p1",
        parentIds: [],
        definitionId: "projectIssuesView",
        instanceId: "cut-1",
        kind: "hydrate",
        meta: { eventType: "cut:mount", view: "projectIssuesView", fromPreload: true },
      },
    ];
    const preloadRes = explainClientState(snap, preloadEvents, {
      kind: "why-refetched",
      view: "projectIssuesView",
    });
    expect(preloadRes.causes).toContain("reused-preload");
    expect(preloadRes.summary).toContain("did not refetch");

    // Parameter change triggered refetch
    const paramEvents: TraceEvent[] = [
      {
        version: 1,
        generation: 1,
        seq: 1,
        origin: "browser",
        traceId: "cut-p1",
        eventId: "ev-1",
        parentIds: [],
        definitionId: "projectIssuesView",
        instanceId: "cut-1",
        kind: "bind",
        meta: { eventType: "cut:mount", view: "projectIssuesView", fromPreload: false },
      },
      {
        version: 1,
        generation: 1,
        seq: 2,
        origin: "browser",
        traceId: "cut-p1",
        eventId: "ev-2",
        parentIds: ["ev-1"],
        definitionId: "projectIssuesView",
        instanceId: "cut-1",
        kind: "derive",
        meta: { eventType: "cut:params", view: "projectIssuesView", params: { projectId: ["p2"] } },
      },
    ];
    const paramRes = explainClientState(snap, paramEvents, {
      kind: "why-refetched",
      view: "projectIssuesView",
    });
    expect(paramRes.causes).toContain("params-changed");
    expect(paramRes.summary).toContain("parameters changed");

    // Dispose + fresh mount
    const remountEvents: TraceEvent[] = [
      {
        version: 1,
        generation: 1,
        seq: 1,
        origin: "browser",
        traceId: "cut-1",
        eventId: "ev-1",
        parentIds: [],
        definitionId: "projectIssuesView",
        kind: "dispose",
        meta: { eventType: "cut:dispose", view: "projectIssuesView" },
      },
      {
        version: 1,
        generation: 1,
        seq: 2,
        origin: "browser",
        traceId: "cut-2",
        eventId: "ev-2",
        parentIds: [],
        definitionId: "projectIssuesView",
        kind: "bind",
        meta: { eventType: "cut:mount", view: "projectIssuesView", fromPreload: false },
      },
    ];
    const remountRes = explainClientState(snap, remountEvents, {
      kind: "why-refetched",
      view: "projectIssuesView",
    });
    expect(remountRes.causes).toContain("remounted-after-dispose");
  });
});

describe("Passive observation invariant & Vite DevTools Kit read-only adapter (§7 & §9)", () => {
  it("triggers 0 extra server subscribes or mutations across full DevTools + Vite adapter lifecycle", async () => {
    interface Issue {
      id: string;
      projectId: string;
      title: string;
      status: "open" | "done";
    }
    const issues = table<Issue>("issues", { key: "id" });
    const filters = localSingleton("filters", { status: "open" as "open" | "done" });

    const projectIssuesView = defineView({
      name: "projectIssues",
      tables: { issues },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .select(({ issues: i }) => ({
            id: i.id,
            projectId: i.projectId,
            title: i.title,
            status: i.status,
          }))
          .orderBy(({ issues: i }) => i.id),
    });

    const openIssuesView = defineDerivedView({
      name: "openIssues",
      from: projectIssuesView,
      state: { filters },
      filter: (row, { filters: f }) => row.status === f.status,
    });

    const harness = createMemoryHarness({
      views: [projectIssuesView],
      tables: [issues],
      localTables: [filters],
      initialData: {
        issues: [{ id: "i1", projectId: "p1", title: "Verify passive devtools", status: "open" }],
      },
    });

    const offline = createOfflineTransport(harness.transport.client);
    const mounted = harness.client.mount(openIssuesView);
    await harness.flush();

    const subsBefore = harness.server.stats().subscribeCount;
    const activeCutsBefore = harness.server.stats().activeCuts;
    const wmBefore = harness.client.lastWatermark;

    // Mount DevTools + Vite DevTools adapter sharing the same passive recorder
    const dt = mountDevtools(harness.client, { target: root, initiallyOpen: false });
    const adapter = createViteDevtoolsAdapter(harness.client, dt.recorder);
    expect(adapter.version).toBe(1);

    const adapterBatches: TraceBatch[] = [];
    const unsubAdapter = adapter.subscribeFrom(adapter.snapshot().cursor, (b) => adapterBatches.push(b));

    // Open, refresh, pick, profile, snapshot, explain, export, close, unmount
    dt.setOpen(true);
    dt.refresh();

    const badge = document.createElement("span");
    document.body.appendChild(badge);
    registerDomAttribution(badge, { view: "openIssues", binding: "issue.title" });
    expect(adapter.inspectNode(badge)?.resolved.view).toBe("openIssues");

    (root.querySelector("[data-uivm-dt-picker]") as HTMLButtonElement).click();
    badge.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    adapter.startProfiling();
    const snapV1 = adapter.snapshot();
    expect(snapV1.version).toBe(1);
    expect(snapV1.capabilities).toContain("trace-v1");
    expect(snapV1.capabilities).toContain("explain-v1");
    expect(snapV1.snapshot).toBeDefined();

    // Verify 0 extra server subscribes or watermark/mutation side-effects!
    expect(harness.server.stats().subscribeCount).toBe(subsBefore);
    expect(harness.server.stats().activeCuts).toBe(activeCutsBefore);
    expect(harness.client.lastWatermark).toBe(wmBefore);
    expect(harness.client.pendingMutations()).toBe(0);

    // Real user mutation flows passively into adapter cursor stream + explain + export
    await harness.client.tx.patch(issues, "i1", { status: "done" }).when("settled");
    await harness.flush();

    expect(adapterBatches.some((b) => b.events.some((e) => e.kind === "send"))).toBe(true);
    expect(adapterBatches.some((b) => b.events.some((e) => e.kind === "ack"))).toBe(true);

    const whyGone = adapter.explain({ kind: "row-disappeared", table: "issues", key: "i1" });
    expect(whyGone.confidence).toBe("observed");
    expect(whyGone.causes).toContain("client-filter-membership");

    const profileSummary = adapter.stopProfiling();
    expect(profileSummary.active).toBe(false);
    expect(profileSummary.sends).toBeGreaterThanOrEqual(1);
    expect(profileSummary.acks).toBeGreaterThanOrEqual(1);

    const exported = adapter.exportRedactedTrace();
    expect(exported.version).toBe(1);
    expect(exported.events.length).toBeGreaterThan(0);

    // Still 0 extra server subscribes caused by DevTools / adapter!
    expect(harness.server.stats().subscribeCount).toBe(subsBefore);

    unsubAdapter();
    adapter.dispose();
    dt.setOpen(false);
    dt.unmount();
    offline.close();
    mounted.dispose();
    await harness.dispose();
  });

  it("explains sweep decisions and lets a developer identify an uncertain operation", () => {
    const client = createMockClient({
      warming: [{
        view: "issueDetail", mode: "observe", reason: "low adoption or high cost",
        limit: 64, proposed: 32, hits: 2, visits: 3, hovers: 10, conversions: 2,
        payloadBytes: 300, estimatedBytes: 100, reserved: 0, bytesPerRow: 100, remainingBytes: 1000,
        buckets: { near: { samples: 12, used: 2 } },
      }],
      atomicOperations: [{
        operationId: "1234567890123:example-operation", state: "uncertain",
        createdAt: 1000, expiresAt: 301000, retryable: true, affectedRows: 2,
      }],
    });
    const dt = mountDevtools(client, { target: root, initiallyOpen: true });
    try {
      root.querySelector<HTMLButtonElement>('[data-uivm-devtools-tab="scheduler"]')!.click();
      const policy = root.querySelector("[data-uivm-warming]")!;
      expect(policy.textContent).toContain("low adoption or high cost");
      expect(policy.textContent).toContain("suggested 32");
      expect(policy.textContent).toContain("Estimated payload");
      root.querySelector<HTMLButtonElement>('[data-uivm-devtools-tab="state"]')!.click();
      const ops = root.querySelector("[data-uivm-atomic-operations]")!;
      expect(ops.textContent).toContain("uncertain");
      expect(ops.textContent).toContain("Retry with same ID");
      ops.querySelector<HTMLElement>(".uvdt-ch")!.click();
      expect(root.textContent).toContain("1234567890123:example-operation");
    } finally { dt.unmount(); }
  });

  it("updates collapsed DevTools pill directly from client.status.get() with 0 client.inspect() calls until opened", async () => {
    const base = createMockClient();
    let status = { online: true, queuedMutations: 0, pendingMutations: 0, activeCuts: 1, watermark: 2n };
    const statusSubs = new Set<(s: typeof status) => void>();
    const clientWithStatus: DevtoolsClientLike = {
      inspect: () => base.inspect(),
      subscribeEvents: (fn) => base.subscribeEvents!(fn),
      status: {
        get: () => status,
        subscribe: (fn) => {
          statusSubs.add(fn);
          return () => statusSubs.delete(fn);
        },
      },
    };

    const dt = mountDevtools(clientWithStatus, { target: root, initiallyOpen: false });
    const pill = root.querySelector("[data-uivm-devtools-toggle]") as HTMLButtonElement;
    expect(base.getInspectCount()).toBe(0);
    expect(pill.textContent).toContain("UIVM");
    expect(pill.textContent).toContain("1 query");

    // Emit client events & status updates while closed -> 0 client.inspect() calls!
    status = { online: false, queuedMutations: 2, pendingMutations: 1, activeCuts: 3, watermark: 9n };
    base.emit({ type: "cut:frame", cutId: "c1", view: "issues", watermark: 9n, deltaCount: 4 });
    for (const s of [...statusSubs]) s(status);
    await Promise.resolve();

    expect(base.getInspectCount()).toBe(0);
    expect(pill.textContent).toContain("Offline · 2 queued");

    // Online with pending writes shows pending count with 0 inspect() calls
    status = { online: true, queuedMutations: 0, pendingMutations: 2, activeCuts: 3, watermark: 9n };
    for (const s of [...statusSubs]) s(status);
    await Promise.resolve();
    expect(base.getInspectCount()).toBe(0);
    expect(pill.textContent).toContain("2 writes pending");

    // Opening drawer triggers client.inspect()
    dt.setOpen(true);
    expect(base.getInspectCount()).toBe(1);

    dt.unmount();
  });

  it("follows a record from sanitized parameters to its sample and exact activity across refreshes", async () => {
    const cut = {
      view: "issueDetail", cutId: "issue:1", watermark: 1n,
      params: { issueId: ["solid-42"], token: ["private-param"] },
      plan: { root: "issues", placement: "server", params: [], server: { joins: [], includes: [] }, client: { joins: [], includes: [] } },
      stats: { active: true, visible: 2, nestedStreams: 0, nestedEntries: 0, mirrorRows: 2 },
      sampleRows: [{ id: "a", title: "First" }, { id: "b", title: "Second", password: "private-row" }],
    };
    const client = createMockClient({ activeCuts: [cut] });
    const dt = mountDevtools(client, { target: root, initiallyOpen: true });
    const find = (selector: string) => root.querySelector<HTMLInputElement>(selector)!;
    const type = (selector: string, value: string) => {
      const input = find(selector);
      input.value = value;
      input.dispatchEvent(new Event("input"));
    };
    try {
      type("[data-uivm-devtools-search]", "private-param");
      expect(root.querySelector("[data-uivm-cut]")).toBeNull();
      type("[data-uivm-devtools-search]", "SOLID-42");
      find(".uvdt-ch").click();
      type(".u-ex input", "private-row");
      expect(find(".u-fields").textContent).toContain("No matching");
      type(".u-ex input", "second");
      expect(find(".u-fields").textContent).toContain("Second");
      expect(root.textContent).not.toContain("private-row");
      type(".u-ex input", "");
      find(".u-ex input").focus();
      client.setSnapshot({ lastWatermark: 2n, activeCuts: [{ ...cut, sampleRows: [...cut.sampleRows].reverse() }] });
      client.emit({ type: "cut:frame", cutId: "issue:1", view: cut.view });
      client.emit({ type: "cut:frame", cutId: "issue:10", view: cut.view });
      await Promise.resolve();
      expect(document.activeElement).toBe(find(".u-ex input"));
      expect(find(".u-fields").textContent).toContain("Second");
      const click = (text: string) => [...root.querySelectorAll("button")].find(b => b.textContent === text)!.click();
      click("Show activity");
      expect(root.querySelectorAll("[data-uivm-event]")).toHaveLength(1);
      find(".uvdt-ev-row").click();
      click("Show query");
      expect(find("[data-uivm-devtools-search]").value).toBe("issue:1");
      expect(find(".u-fields").textContent).toContain("Second");
      client.emit({ type: "session:reset" });
      await Promise.resolve();
      expect(find("[data-uivm-devtools-search]").value).toBe("");
      expect(root.querySelector(".u-fields")).toBeNull();
    } finally { dt.unmount(); }
  });

  it("redacts secrets in collapsed previews (singleton local tables, query params, derived values)", () => {
    const client = createMockClient({
      lastWatermark: 4n,
      activeCuts: [
        {
          cutId: "cut-auth",
          view: "userProfile",
          params: {
            "users.id": ["u-1"],
            "users.token": ["test-secret"],
            "users.note": ["Bearer inline-secret-xyz"],
          },
          watermark: 4n,
          plan: {
            root: "users",
            placement: "server",
            params: [],
            server: { joins: [], includes: [] },
            client: { joins: [], includes: [] },
          },
          stats: { active: true, visible: 1, nestedStreams: 0, nestedEntries: 0, mirrorRows: 1 },
          sampleRows: [{ id: "u-1", token: "test-secret" }],
        },
      ],
      derivedViews: [
        {
          id: "dv-secret",
          name: "authSummary",
          kind: "value",
          sources: ["userProfile"],
          sample: { ok: "yes", token: "test-secret", header: "Bearer derived-secret" },
        },
      ],
      localTableDetails: [
        {
          name: "authSession",
          rows: 1,
          persist: false,
          broadcast: false,
          singleton: true,
          sampleRows: [{ user: "alice", token: "test-secret", password: "pw-secret", header: "Bearer local-secret" }],
        },
      ],
    });

    const dt = mountDevtools(client, { target: root, initiallyOpen: true });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;

    // Queries tab collapsed previews must NEVER leak secrets
    expect(panel.textContent).toContain("u-1");
    expect(panel.textContent).not.toContain("test-secret");
    expect(panel.textContent).not.toContain("inline-secret-xyz");
    expect(panel.textContent).not.toContain("derived-secret");

    // State tab collapsed singleton preview must NEVER leak secrets
    (panel.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain('"alice"');
    expect(panel.textContent).not.toContain("test-secret");
    expect(panel.textContent).not.toContain("pw-secret");
    expect(panel.textContent).not.toContain("local-secret");

    dt.unmount();
  });

  it("purges retained Activity events, pre-reset batch, inspector selection, and expansion keys on session:reset, and excludes session:reset from Errors filter", async () => {
    const client = createMockClient({
      lastWatermark: 1n,
      activeCuts: [
        {
          cutId: "cut-1",
          view: "issues",
          params: {},
          watermark: 1n,
          plan: { root: "issues", placement: "server", params: [], server: { joins: [], includes: [] }, client: { joins: [], includes: [] } },
          stats: { active: true, visible: 1, nestedStreams: 0, nestedEntries: 0, mirrorRows: 1 },
          sampleRows: [{ id: "i1", title: "Old session row" }],
        },
      ],
    });
    const dt = mountDevtools(client, { target: root, initiallyOpen: true });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;

    // Expand card + pick DOM node + record pre-reset events
    (panel.querySelector('[data-uivm-cut="cut-1"] .uvdt-ch') as HTMLElement).click();
    expect(panel.querySelector('[data-uivm-cut="cut-1"] .uvdt-ch')?.getAttribute("aria-expanded")).toBe("true");

    const badge = document.createElement("div");
    document.body.appendChild(badge);
    registerDomAttribution(badge, { view: "issues", binding: "oldSession.secret" });
    (panel.querySelector("[data-uivm-dt-picker]") as HTMLButtonElement).click();
    badge.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(panel.querySelector('[data-uivm-dt-inspector="true"]')).not.toBeNull();

    client.emit({ type: "cut:mount", cutId: "cut-1", view: "oldSecretView" });
    await Promise.resolve();

    (panel.querySelector('[data-uivm-devtools-tab="events"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain("oldSecretView");

    // Emit pre-reset event + session:reset in the SAME microtask turn
    client.emit({ type: "mutation:send", clientSeq: 99, table: "oldPrivateTable", op: "update", key: "k1" });
    client.emit({ type: "session:reset" });
    await Promise.resolve();

    // Retained & pre-reset events are purged; only neutral session:reset marker remains
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(1);
    expect(panel.querySelector('[data-uivm-event="session:reset"]')).not.toBeNull();
    expect(panel.textContent).not.toContain("oldSecretView");
    expect(panel.textContent).not.toContain("oldPrivateTable");
    expect(panel.textContent).toContain("Session changed");

    // Stale inspector card is cleared
    expect(panel.querySelector('[data-uivm-dt-inspector]')).toBeNull();

    // session:reset is excluded from Errors filter
    (panel.querySelector('[data-uivm-devtools-filter="errors"]') as HTMLButtonElement).click();
    expect(panel.querySelectorAll("[data-uivm-event]").length).toBe(0);

    // Expansion state was cleared on session:reset
    (panel.querySelector('[data-uivm-devtools-tab="cuts"]') as HTMLButtonElement).click();
    expect(panel.querySelector('[data-uivm-cut="cut-1"] .uvdt-ch')?.getAttribute("aria-expanded")).toBe("false");

    dt.unmount();
  });

  it("exports >64-event traces without truncation and reports async clipboard success vs Copy failed", async () => {
    const client = createMockClient();
    const dt = mountDevtools(client, { target: root, initiallyOpen: true, maxEvents: 100 });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;

    for (let i = 1; i <= 80; i++) {
      client.emit({ type: "cut:frame", cutId: "c1", view: "issues", watermark: BigInt(i), deltaCount: 1 });
    }
    await Promise.resolve();

    let copied = "";
    const writeText = vi.fn(async (text: string) => {
      copied = text;
    });
    const origClip = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    try {
      const exportBtn = panel.querySelector("[data-uivm-dt-export]") as HTMLButtonElement;
      expect(exportBtn.textContent).toBe("Copy trace");
      exportBtn.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(exportBtn.textContent).toBe("Copied");
      const parsed = JSON.parse(copied) as { events: unknown[] };
      expect(parsed.events.length).toBe(80);
      expect(copied).not.toContain("[+16 more]");

      // Now simulate async clipboard rejection -> must report "Copy failed"
      writeText.mockRejectedValueOnce(new Error("clipboard denied"));
      exportBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(exportBtn.textContent).toBe("Copy failed");
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClip, configurable: true });
      dt.unmount();
    }
  });

  it("renders pagination coverage, avoids (+undefined)/direct scan/contradictory empty rows, unifies pending actions, and preserves keyboard focus across refresh", async () => {
    const client = createMockClient({
      lastWatermark: 7n,
      status: { online: true, queuedMutations: 0, pendingMutations: 1, activeCuts: 4, watermark: 7n },
      pendingMutations: [],
      pendingActions: [{ clientSeq: 12, kind: "action", action: "issues.archive" }],
      activeCuts: [
        {
          cutId: "cut-page",
          view: "paginatedIssues",
          params: {},
          watermark: 7n,
          confirmedRows: 20,
          targetRows: 40,
          expanding: true,
          hasMore: true,
          freshness: "live",
          plan: {
            root: "issues",
            placement: "split",
            serverAggregate: true,
            params: [],
            server: { where: [{ col: "status" }], orderBy: [{ col: "id" }], joins: [], includes: [], limit: { count: 20, overscan: 5 } },
            client: { joins: [], includes: [], limit: { count: 20 } },
          },
          stats: { active: true, visible: 120, nestedStreams: 0, nestedEntries: 0, mirrorRows: 25 },
          sampleRows: Array.from({ length: 25 }, (_, i) => ({ id: `i-${i}` })),
        },
        {
          cutId: "cut-no-preview",
          view: "unpreviewedIssues",
          params: {},
          watermark: 7n,
          plan: { root: "issues", placement: "server", params: [], server: { joins: [], includes: [] }, client: { joins: [], includes: [] } },
          stats: { active: true, visible: 1, nestedStreams: 0, nestedEntries: 0, mirrorRows: 1 },
          sampleRows: [],
        },
        {
          cutId: "cut-waiting",
          view: "loadingIssues",
          params: {},
          watermark: 7n,
          freshness: "warming",
          plan: { root: "issues", placement: "server", params: [], server: { joins: [], includes: [] }, client: { joins: [], includes: [] } },
          stats: { active: true, visible: 0, nestedStreams: 0, nestedEntries: 0, mirrorRows: 0 },
        },
        {
          cutId: "cut-error",
          view: "failedIssues",
          params: {},
          watermark: 7n,
          error: "Permission denied",
          plan: { root: "issues", placement: "server", params: [], server: { joins: [], includes: [] }, client: { joins: [], includes: [] } },
          stats: { active: true, visible: 0, nestedStreams: 0, nestedEntries: 0, mirrorRows: 0 },
        },
      ],
    });

    const dt = mountDevtools(client, { target: root, initiallyOpen: true });
    const panel = root.querySelector("[data-uivm-devtools-panel]") as HTMLElement;

    // Pagination progress on Query card
    const pageCard = panel.querySelector('[data-uivm-cut="cut-page"]') as HTMLElement;
    expect(pageCard.textContent).toContain("20 of 40 requested · Loading more…");

    // Focus card header, expand via Enter, refresh snapshot -> keyboard focus is preserved!
    const pageBtn = pageCard.querySelector(".uvdt-ch") as HTMLElement;
    pageBtn.focus();
    expect(document.activeElement).toBe(pageBtn);
    pageBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const expandedBtn = panel.querySelector('[data-uivm-cut="cut-page"] .uvdt-ch') as HTMLElement;
    expect(expandedBtn.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(expandedBtn);

    dt.refresh();
    const refreshedBtn = panel.querySelector('[data-uivm-cut="cut-page"] .uvdt-ch') as HTMLElement;
    expect(document.activeElement).toBe(refreshedBtn);

    // No (+undefined), no misleading direct scan, accurate sample cap label
    const expandedText = panel.querySelector('[data-uivm-cut="cut-page"]')?.textContent ?? "";
    expect(expandedText).not.toContain("(+undefined)");
    expect(expandedText).not.toContain("direct scan");
    expect(expandedText).toContain("20 rows · 5 buffered");
    expect(expandedText).toContain("1 filter");
    expect(expandedText).toContain("sorted");
    expect(expandedText).toContain("grouped");
    expect(expandedText).toContain("Sample rows · 25 of 120");

    // Distinguish visible>0 with empty sample vs waiting vs failed
    (panel.querySelector('[data-uivm-cut="cut-no-preview"] .uvdt-ch') as HTMLElement).click();
    expect(panel.querySelector('[data-uivm-cut="cut-no-preview"]')?.textContent).toContain("Row preview unavailable.");
    expect(panel.querySelector('[data-uivm-cut="cut-no-preview"]')?.textContent).not.toContain("No matching rows.");

    (panel.querySelector('[data-uivm-cut="cut-waiting"] .uvdt-ch') as HTMLElement).click();
    expect(panel.querySelector('[data-uivm-cut="cut-waiting"]')?.textContent).toContain("Loading…");
    expect(panel.querySelector('[data-uivm-cut="cut-waiting"]')?.textContent).toContain("Waiting for data…");

    (panel.querySelector('[data-uivm-cut="cut-error"] .uvdt-ch') as HTMLElement).click();
    expect(panel.querySelector('[data-uivm-cut="cut-error"]')?.textContent).toContain("Failed");
    expect(panel.querySelector('[data-uivm-cut="cut-error"]')?.textContent).toContain("Query failed: Permission denied");

    // Unified pending actions appear in State tab and badge
    expect(panel.querySelector('[data-uivm-devtools-tab="state"]')?.textContent).toContain("1");
    (panel.querySelector('[data-uivm-devtools-tab="state"]') as HTMLButtonElement).click();
    expect(panel.textContent).toContain("Action");
    expect(panel.textContent).toContain("issues.archive");
    expect(panel.textContent).not.toContain("No outstanding writes.");

    // Already-handled Escape does not close drawer; unhandled Escape closes and returns focus to launcher
    const handledEsc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    handledEsc.preventDefault();
    window.dispatchEvent(handledEsc);
    expect(dt.isOpen()).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(dt.isOpen()).toBe(false);
    expect(document.activeElement).toBe(root.querySelector("[data-uivm-devtools-toggle]"));

    dt.unmount();
  });
});

describe("Hardening: redactTraceValue, ring buffer edge cases, DOM attribution, Picker, live explain, & adapter cleanup", () => {
  it("redactTraceValue handles circular refs, mutual cycles, depth guards, exotic JS types, sensitive keys/patterns, and ALWAYS succeeds with JSON.stringify", () => {
    // 1. Direct & mutual circular objects, circular arrays, Maps, Sets, and shared non-circular DAG
    const selfObj: Record<string, unknown> = { label: "self" };
    selfObj.self = selfObj;

    const mutualA: Record<string, unknown> = { name: "A" };
    const mutualB: Record<string, unknown> = { name: "B", a: mutualA };
    mutualA.b = mutualB;

    const circArr: unknown[] = [1, "two"];
    circArr.push(circArr);

    const sharedLeaf = { id: "shared-1" };
    const dag = { left: sharedLeaf, right: sharedLeaf };

    // Deeply nested object beyond maxDepth
    let deep: Record<string, unknown> = { leaf: "bottom" };
    for (let i = 0; i < 12; i++) deep = { level: i, child: deep };

    // Hostile Error getter & Bearer credential in Error message
    const upstreamErr = new Error("Upstream failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig header");
    const hostileErr = new Error("ok");
    Object.defineProperty(hostileErr, "message", {
      get() {
        throw new Error("getter boom");
      },
    });

    // Map with Object.create(null) key, sensitive keys, and circular value
    const nullProtoKey = Object.create(null) as object;
    const mixedMap = new Map<unknown, unknown>([
      ["safeKey", 42],
      ["accessToken", "tok-map-secret"],
      ["API_KEY", "ak-map-secret"],
      [nullProtoKey, "null-proto-value"],
      [Symbol("symKey"), "sym-val"],
    ]);
    mixedMap.set("selfMap", mixedMap);

    // Set with circular self-reference & large Set truncation
    const circSet = new Set<unknown>(["alpha", 99n]);
    circSet.add(circSet);
    const bigSet = new Set<number>(Array.from({ length: 100 }, (_, i) => i));

    // Revoked Proxy
    const { proxy: revokedProxy, revoke } = Proxy.revocable({ a: 1 }, {});
    revoke();

    // Own __proto__ property (via JSON.parse)
    const protoObj = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as Record<string, unknown>;

    // Case-insensitive sensitive keys across all variants
    const sensitiveBag = {
      PASSWORD: "p1",
      Passwd: "p2",
      passphrase: "p3",
      secret: "s1",
      mySecretKey: "s2",
      token: "t1",
      accessToken: "t2",
      refreshToken: "t3",
      Authorization: "Bearer super-secret-jwt",
      Cookie: "sid=123",
      apiKey: "k1",
      api_key: "k2",
      privateKey: "pk1",
      sessionId: "sess1",
      ssn: "000-00-0000",
      creditCard: "4111",
      credit_card: "4222",
      jwt: "eyJ...",
      oauthState: "oa1",
      csrfToken: "csrf1",
      author: "ada",
      authorId: "u-ada",
      inlineHeader1: "Header Bearer abc.def_123:456 end",
      inlineHeader2: "Header Basic dXNlcjpwYXNz== end",
    };

    const payload = {
      selfObj,
      mutualA,
      circArr,
      dag,
      deep,
      big: 9007199254740993n,
      sym: Symbol("hidden"),
      fn: () => "hidden",
      undef: undefined,
      nil: null,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      validDate: new Date("2026-01-01T00:00:00.000Z"),
      invalidDate: new Date(Number.NaN),
      regex: /Bearer\s+\S+/gi,
      bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      buf: new ArrayBuffer(16),
      upstreamErr,
      hostileErr,
      mixedMap,
      circSet,
      bigSet,
      revokedProxy,
      protoObj,
      sensitiveBag,
    };

    const redacted = redactTraceValue(payload, { maxDepth: 6, maxArrayLength: 10 }) as Record<string, any>;
    const json = JSON.stringify(redacted);
    expect(typeof json).toBe("string");

    // Verify top-level primitives / exotic values never throw with JSON.stringify
    for (const edge of [
      undefined,
      null,
      42n,
      Symbol("top"),
      () => {},
      new Uint8Array(1024),
      new ArrayBuffer(32),
      selfObj,
      mutualA,
      circArr,
      hostileErr,
      revokedProxy,
    ]) {
      expect(() => JSON.stringify(redactTraceValue(edge))).not.toThrow();
    }

    // NaN options cannot bypass depth guard
    expect(() =>
      JSON.stringify(redactTraceValue(deep, { maxDepth: Number.NaN, maxArrayLength: Number.NaN, maxStringLength: Number.NaN })),
    ).not.toThrow();

    // Circular markers & DAG preservation
    expect(redacted.selfObj.self).toBe("[Circular]");
    expect(redacted.mutualA.b.a).toBe("[Circular]");
    expect(redacted.circArr).toEqual([1, "two", "[Circular]"]);
    expect(redacted.dag).toEqual({ left: { id: "shared-1" }, right: { id: "shared-1" } });

    // Types
    expect(redacted.big).toBe("9007199254740993n");
    expect("sym" in redacted).toBe(false);
    expect("fn" in redacted).toBe(false);
    expect(redacted.nil).toBeNull();
    expect(redacted.validDate).toBe("2026-01-01T00:00:00.000Z");
    expect(redacted.invalidDate).toBe("Invalid Date");
    expect(redacted.bytes).toBe("[Uint8Array(4)]");
    expect(redacted.buf).toBe("[ArrayBuffer(16)]");
    expect(redacted.upstreamErr.message).toContain("[REDACTED]");
    expect(redacted.upstreamErr.message).not.toContain("eyJhbGci");
    expect(redacted.hostileErr).toEqual({ name: "Error", message: "" });
    expect(redacted.mixedMap.safeKey).toBe(42);
    expect(redacted.mixedMap["[Object]"]).toBe("null-proto-value");
    expect(redacted.mixedMap.selfMap).toBe("[Circular]");
    expect(redacted.circSet).toEqual(["alpha", "99n", "[Circular]"]);
    expect(redacted.bigSet[redacted.bigSet.length - 1]).toBe("[+90 more]");
    expect(redacted.revokedProxy).toBe("[Uninspectable]");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Sensitive keys stripped, benign keys preserved, inline credentials redacted
    expect(redacted.sensitiveBag.author).toBe("ada");
    expect(redacted.sensitiveBag.authorId).toBe("u-ada");
    expect(redacted.sensitiveBag.inlineHeader1).toBe("Header [REDACTED] end");
    expect(redacted.sensitiveBag.inlineHeader2).toBe("Header [REDACTED] end");
    const lowerJson = json.toLowerCase();
    for (const secret of [
      "p1",
      "p2",
      "p3",
      "tok-map-secret",
      "ak-map-secret",
      "super-secret-jwt",
      "000-00-0000",
      "dXNlcjpwYXNz".toLowerCase(),
      "abc.def_123",
    ]) {
      expect(lowerJson).not.toContain(secret);
    }
  });

  it("createTraceRecorder handles oversized events > maxBytes without corrupting state, supports session:reset continuation, and round-trips into profileTrace()", () => {
    const client = createMockClient();
    const recorder = createTraceRecorder(client, { maxEvents: 10, maxBytes: 400 });

    // Record two small valid events first
    const ev1 = recorder.record({ definitionId: "issues", kind: "bind", durationMs: 4 });
    const ev2 = recorder.record({ definitionId: "issues", kind: "delta", rowsIn: 2, rowsOut: 2, durationMs: 8 });
    expect(recorder.stats().count).toBe(2);
    expect(recorder.stats().bytes).toBeLessThanOrEqual(400);

    // Oversized event whose meta exceeds maxBytes gets meta trimmed and STILL fits
    const ev3 = recorder.record({
      definitionId: "issues",
      kind: "delta",
      rowsIn: 1,
      rowsOut: 1,
      meta: { hugeNote: "x".repeat(500) },
    });
    expect(ev3.seq).toBe(3);
    expect(recorder.stats().bytes).toBeLessThanOrEqual(400);

    // Single truly oversized event (definitionId itself > maxBytes) must NOT loop or corrupt state
    const cursorBeforeHuge = recorder.cursor();
    recorder.record({
      definitionId: "oversized_" + "z".repeat(500),
      kind: "write",
      fields: ["a", "b", "c"],
    });
    expect(recorder.stats().bytes).toBeLessThanOrEqual(400);
    expect(recorder.stats().bytes).toBeGreaterThanOrEqual(0);
    expect(recorder.stats().droppedCount).toBeGreaterThan(0);

    // Subsequent normal event still records cleanly and cursor reports the gap accurately
    const ev5 = recorder.record({ definitionId: "issues", kind: "ack", durationMs: 12 });
    expect(ev5.seq).toBe(5);
    expect(recorder.stats().count).toBe(1);
    const afterHuge = recorder.getEventsSince(cursorBeforeHuge);
    expect(afterHuge.gap).toBe(true);
    expect(afterHuge.droppedCount).toBe(1);
    expect(afterHuge.events.map((e) => e.seq)).toEqual([5]);

    // Negative / NaN cursor seq is safely clamped
    const negBatch = recorder.getEventsSince({ generation: 1, seq: -50 });
    expect(negBatch.gap).toBe(true);
    expect(negBatch.droppedCount).toBe(4);

    // session:reset clears buffer, bumps generation, and stays usable for subsequent events
    const resetRecorder = createTraceRecorder(client, { maxEvents: 50, maxBytes: 50_000 });
    client.emit({ type: "cut:mount", cutId: "c-old", view: "projectIssues", fromPreload: false });
    expect(resetRecorder.stats().count).toBe(1);

    client.emit({ type: "session:reset" });
    expect(resetRecorder.stats().count).toBe(0);
    expect(resetRecorder.cursor()).toEqual({ generation: 2, seq: 0 });

    client.emit({ type: "cut:mount", cutId: "c-next", view: "projectIssues", fromPreload: false });
    client.emit({ type: "cut:frame", cutId: "c-next", view: "projectIssues", watermark: 1n, deltaCount: 4 });
    client.emit({ type: "mutation:send", clientSeq: 1, table: "issues", op: "update", key: "i-1" });
    client.emit({ type: "mutation:ack", clientSeq: 1, table: "issues", op: "update", key: "i-1", ok: true, watermark: 2n });

    expect(resetRecorder.cursor()).toEqual({ generation: 2, seq: 4 });
    expect(resetRecorder.stats().count).toBe(4);

    // Round-trip exported JSON cleanly through profileTrace() from compiler
    const exportedJson = JSON.stringify(resetRecorder.exportRedactedTrace());
    const report = profileTrace(JSON.parse(exportedJson));
    expect(report.totalEvents).toBe(4);
    expect(report.byKind.bind).toBe(1);
    expect(report.byKind.delta).toBe(1);
    expect(report.byKind.send).toBe(1);
    expect(report.byKind.ack).toBe(1);
    expect(report.totalRowsOut).toBe(4);
    expect(report.definitions.projectIssues?.binds).toBe(1);
    expect(report.definitions.projectIssues?.retainedBinds).toBe(1);

    expect(ev1.seq).toBe(1);
    expect(ev2.seq).toBe(2);
    resetRecorder.dispose();
    recorder.dispose();
  });

  it("inspectDomNode handles Text nodes, detached nodes, non-Elements, Shadow DOM hosts, and withDevtools(h, recorder) bridge", () => {
    // Detached element with attribution
    const detached = document.createElement("div");
    registerDomAttribution(detached, { view: "detachedView", fields: ["title", "password"] });
    const detachedText = document.createTextNode("detached text");
    detached.appendChild(detachedText);
    const detachedChain = inspectDomNode(detachedText);
    expect(detachedChain?.target).toBe("#text");
    expect(detachedChain?.resolved.view).toBe("detachedView");
    expect(detachedChain?.resolved.fields).toEqual(["title"]);

    // Non-Element nodes (Comment, DocumentFragment, null, undefined)
    expect(inspectDomNode(document.createComment("c"))).toBeUndefined();
    expect(inspectDomNode(document.createDocumentFragment())).toBeUndefined();
    expect(inspectDomNode(null)).toBeUndefined();
    expect(inspectDomNode(undefined)).toBeUndefined();

    // Shadow DOM host boundary traversal
    const host = document.createElement("div");
    host.setAttribute("data-key", "shadow-row-1");
    document.body.appendChild(host);
    registerDomAttribution(host, { surface: "ShadowHostSurface", view: "shadowView" });
    const shadow = host.attachShadow({ mode: "open" });
    const innerBtn = document.createElement("button");
    innerBtn.textContent = "Inside Shadow";
    shadow.appendChild(innerBtn);
    const innerText = innerBtn.firstChild!;

    const shadowChain = inspectDomNode(innerText);
    expect(shadowChain?.target).toBe("#text");
    expect(shadowChain?.resolved.surface).toBe("ShadowHostSurface");
    expect(shadowChain?.resolved.view).toBe("shadowView");
    expect(shadowChain?.resolved.key).toBe("shadow-row-1");

    // withDevtools(h, recorder) bridge -> inspectDomNode automatically resolves binding & view!
    const domRecorder = createDevtoolsRecorder();
    const hDev = withDevtools(h, domRecorder, {
      componentName: "IssueRowCard",
      definitionId: "projectIssues",
      sourceSpan: { file: "src/IssueRowCard.ts", line: 12, column: 4 },
    });
    const rowAccessor = trackFieldReads(() => ({ id: "i-7", title: "Bridge test" }));
    const mounted = mount(root, () =>
      hDev.li({ "data-key": "i-7", class: "issue-row" }, [
        hDev.span({ class: "issue-title" }, [hDev.text(() => rowAccessor().title)]),
      ]),
    );

    const spanEl = root.querySelector(".issue-title") as HTMLElement;
    const textNode = spanEl.firstChild!;
    const bridged = inspectDomNode(textNode);
    expect(bridged).toBeDefined();
    expect(bridged!.resolved.component).toBe("IssueRowCard");
    expect(bridged!.resolved.view).toBe("projectIssues");
    expect(bridged!.resolved.key).toBe("i-7");
    expect(bridged!.resolved.fields).toContain("title");
    expect(bridged!.resolved.source).toEqual({ file: "src/IssueRowCard.ts", line: 12, column: 4 });

    mounted.unmount();
  });

  it("DevTools Element Picker cancels cleanly on Escape without closing panel and leaks zero global listeners on unmount", () => {
    const winAdds = new Map<string, number>();
    const docAdds = new Map<string, number>();
    const origWinAdd = window.addEventListener.bind(window);
    const origWinRem = window.removeEventListener.bind(window);
    const origDocAdd = document.addEventListener.bind(document);
    const origDocRem = document.removeEventListener.bind(document);

    const winAddSpy = vi.spyOn(window, "addEventListener").mockImplementation((type, listener, opts) => {
      winAdds.set(type, (winAdds.get(type) ?? 0) + 1);
      return origWinAdd(type, listener, opts);
    });
    const winRemSpy = vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, opts) => {
      winAdds.set(type, (winAdds.get(type) ?? 0) - 1);
      return origWinRem(type, listener, opts);
    });
    const docAddSpy = vi.spyOn(document, "addEventListener").mockImplementation((type, listener, opts) => {
      docAdds.set(type, (docAdds.get(type) ?? 0) + 1);
      return origDocAdd(type, listener, opts);
    });
    const docRemSpy = vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, opts) => {
      docAdds.set(type, (docAdds.get(type) ?? 0) - 1);
      return origDocRem(type, listener, opts);
    });

    try {
      const client = createMockClient();
      const dt = mountDevtools(client, { target: root, initiallyOpen: true });

      const targetEl = document.createElement("div");
      targetEl.textContent = "Hover target";
      document.body.appendChild(targetEl);
      registerDomAttribution(targetEl, { view: "issuesView", binding: "issue.title" });

      const pickerBtn = root.querySelector("[data-uivm-dt-picker]") as HTMLButtonElement;
      pickerBtn.click();
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("true");

      // Hover over child Text node highlights its parent Element
      targetEl.firstChild!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      expect(document.querySelector("[data-uivm-dt-highlight]")).not.toBeNull();

      // Escape cancels picker cleanly WITHOUT closing the DevTools panel
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("false");
      expect(document.querySelector("[data-uivm-dt-highlight]")).toBeNull();
      expect(dt.isOpen()).toBe(true);

      // Activate picker again and unmount directly while active -> zero leaked listeners!
      pickerBtn.click();
      expect(pickerBtn.getAttribute("aria-pressed")).toBe("true");
      dt.unmount();

      for (const [, balance] of winAdds) expect(balance).toBe(0);
      for (const [, balance] of docAdds) expect(balance).toBe(0);
      expect(document.querySelector("[data-uivm-dt-highlight]")).toBeNull();
    } finally {
      winAddSpy.mockRestore();
      winRemSpy.mockRestore();
      docAddSpy.mockRestore();
      docRemSpy.mockRestore();
    }
  });

  it("explainClientState handles live IvmClient with mounted views, derived views, local singletons, and rejected actions + createViteDevtoolsAdapter unsubscribes on dispose", async () => {
    interface Item {
      id: string;
      title: string;
      status: "open" | "closed";
    }
    const items = table<Item>("items", { key: "id" });
    const uiFilters = localSingleton("uiFilters", { status: "open" as "open" | "closed" });
    const guardedAction = defineAction({
      name: "items.restricted",
      input: Schema.Struct({ id: Schema.String }),
      output: Schema.Struct({ ok: Schema.Boolean }),
    });

    const itemsView = defineView({
      name: "itemsView",
      tables: { items },
      query: (q, t) =>
        q
          .from({ items: t.items })
          .select(({ items: i }) => ({ id: i.id, title: i.title, status: i.status }))
          .orderBy(({ items: i }) => i.id),
    });

    const openItemsView = defineDerivedView({
      name: "openItemsView",
      from: itemsView,
      state: { uiFilters },
      filter: (row, { uiFilters: f }) => row.status === f.status,
    });

    const harness = createMemoryHarness({
      views: [itemsView],
      tables: [items],
      localTables: [uiFilters],
      actions: [
        implementAction(guardedAction, {
          handler: () => {
            throw new IvmAuthError({ message: "Forbidden action" });
          },
        }),
      ],
      initialData: {
        items: [{ id: "it-1", title: "Live explain test", status: "open" }],
      },
    });

    const sharedRecorder = createTraceRecorder(harness.client);
    const adapter = createViteDevtoolsAdapter(harness.client, sharedRecorder);

    const received: TraceBatch[] = [];
    // Deliberately do NOT call the returned unsub — adapter.dispose() must clean it up!
    adapter.subscribeFrom(sharedRecorder.cursor(), (b) => received.push(b));

    const mounted = harness.client.mount(openItemsView);
    await harness.flush();

    // Trigger a rejected server action
    await expect(harness.client.action(guardedAction, { id: "it-1" })).rejects.toThrow();
    await harness.flush();

    // Explain rejected action against live client state
    const whyNotUpdated = adapter.explain({ kind: "why-not-updated", view: "itemsView" });
    expect(whyNotUpdated.confidence).toBe("observed");
    expect(whyNotUpdated.causes).toContain("action-rejected");
    expect(whyNotUpdated.summary).toContain("action");

    // Explain local singleton is recognized (not falsely reported as view-not-mounted)
    const localExplain = adapter.explain({ kind: "why-not-updated", view: "uiFilters" });
    expect(localExplain.causes).not.toContain("view-not-mounted");
    expect(localExplain.steps.some((s) => s.stage === "local-table")).toBe(true);

    // Dispose adapter and verify leaked subscription no longer fires while sharedRecorder stays alive
    const countBeforeDispose = received.length;
    adapter.dispose();

    sharedRecorder.record({ definitionId: "itemsView", kind: "delta", rowsOut: 1 });
    expect(received.length).toBe(countBeforeDispose);
    expect(sharedRecorder.stats().count).toBeGreaterThan(0);

    sharedRecorder.dispose();
    mounted.dispose();
    await harness.dispose();
  });
});
