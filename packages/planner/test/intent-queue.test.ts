// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { Schema } from "@doeixd/uivm-core";
import { createClient, createInMemoryTransport, createServer, defineAction, implementAction } from "../src/index.js";
import { createIntentQueue, type IntentWrite } from "../src/pipeline-entry.js";

function setup() {
  const mem = createInMemoryTransport();
  const client = createClient({ transport: mem.client, views: [] });
  return { mem, client };
}

afterEach(() => { vi.useRealTimers(); });

describe("per-entity intent queue", () => {
  it("replays the 2s rejection after navigation without losing later edits or blocking another key", async () => {
    vi.useFakeTimers();
    const { client } = setup();
    const initial = { status: "open", priority: "low", assignee: "" };
    type Issue = typeof initial;
    type Edit = Partial<Issue>;
    const server = new Map<string, { version: number; value: Issue }>(["a", "b"].map(key => [key, { version: 7, value: initial }] as const));
    const sent: IntentWrite<Edit>[] = [];
    const queue = createIntentQueue<Issue, Edit>(client, {
      apply: (base, patch) => ({ ...base, ...patch }),
      async write(request) {
        sent.push(request);
        if (sent.length === 1) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          throw new Error("Forbidden status");
        }
        const { key, expectedVersion, intent, operationId } = request;
        const row = server.get(key)!;
        if (expectedVersion !== row.version) throw new Error("Conflict");
        row.value = { ...row.value, ...intent };
        row.version++;
        return { ...row, operationId };
      },
    });
    for (const [key, row] of server) queue.confirm(key, { ...row });
    const detail = queue.watch("a");
    const render = vi.fn();
    const leave = detail.subscribe(render);
    const first = queue.enqueue("a", { status: "in progress" });
    expect(detail()?.value.status).toBe("in progress");
    await vi.advanceTimersByTimeAsync(200);
    queue.enqueue("a", { priority: "high" });
    await vi.advanceTimersByTimeAsync(200);
    queue.enqueue("a", { assignee: "Pat" });
    await vi.advanceTimersByTimeAsync(200);
    queue.enqueue("a", { status: "done" });
    const final = { status: "done", priority: "high", assignee: "Pat" };
    expect(detail()?.value).toEqual(final);
    leave();
    queue.enqueue("b", { status: "done" });
    await vi.advanceTimersByTimeAsync(1399);
    expect(queue.watch("b")()?.confirmed.value.status).toBe("done");
    expect(queue.watch("b")()?.failures).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(queue.evict("a")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(render).toHaveBeenCalledTimes(4);
    expect(sent.filter(op => op.key === "a").map(op => op.expectedVersion)).toEqual([7, 7, 8, 9]);
    expect(queue.watch("a")()).toMatchObject({
      confirmed: { version: 10, value: final }, value: final, pending: [],
      failures: [{ operationId: first, intent: { status: "in progress" }, error: new Error("Forbidden status") }],
    });
    expect(queue.evict("a")).toBe(false);
    queue.dismiss("a", first);
    expect(queue.evict("a")).toBe(true);
    client.dispose();
  });

  it("keeps temporary comment IDs stable, retries only on request and ignores stale or early echoes", async () => {
    const { client } = setup();
    type Comment = { id: string; body: string };
    let attempt = 0;
    const queue = createIntentQueue<Comment[], string>(client, {
      apply: (rows, body, id) => [...rows, { id, body }],
      async write({ intent, operationId, expectedVersion }) {
        if (++attempt === 1) throw new Error("Rejected");
        return { version: expectedVersion + 1, operationId, value: [{ id: "server", body: intent }] };
      },
    });
    const comments = queue.watch("a");
    queue.confirm("a", { version: 0, value: [] });
    const first = queue.enqueue("a", "draft");
    expect(comments()?.value).toEqual([{ id: first, body: "draft" }]);
    await Promise.resolve();
    expect(comments()?.value).toEqual([]);
    expect(comments()?.failures[0]?.intent).toBe("draft");
    const second = queue.retry("a", first);
    expect(second).not.toBe(first);
    queue.confirm("a", { version: 1, value: [{ id: "server", body: "draft" }] });
    expect(comments()?.value).toEqual([{ id: second, body: "draft" }]);
    await Promise.resolve();
    queue.confirm("a", { version: 0, value: [] });
    expect(comments()?.value).toEqual([{ id: "server", body: "draft" }]);
    expect(comments()?.failures).toEqual([]);
    client.dispose();
  });

  it("does not consolidate increments and drops prior-session acknowledgments and unsent work", async () => {
    const { client } = setup();
    const write = vi.fn(async ({ intent, operationId, expectedVersion }: IntentWrite<number>) =>
      ({ version: expectedVersion + 1, value: expectedVersion + intent, operationId }));
    const queue = createIntentQueue<number, number>(client, { apply: (a, b) => a + b, write });
    const count = queue.watch("a");
    queue.confirm("a", { version: 0, value: 0 });
    queue.enqueue("a", 1);
    queue.enqueue("a", 1);
    expect(count()?.value).toBe(2);
    queue.confirm("a", { version: 3, value: 3 });
    await Promise.resolve();
    expect(count()?.value).toBe(4);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0].expectedVersion).toBe(3);
    queue.enqueue("a", 1);
    client.resetSession();
    expect(count()).toBeUndefined();
    queue.confirm("a", { version: 0, value: 0 });
    await Promise.resolve();
    expect(count()?.value).toBe(0);
    expect(write).toHaveBeenCalledTimes(2);
    client.dispose();
    expect(count()).toBeUndefined();
    expect(() => queue.confirm("a", { version: 0, value: 0 })).toThrow();
  });

  it("matches serial execution for mixed edits, increments, inserts and rejected operations", async () => {
    const { client } = setup();
    type Edit = { set: number } | { increment: number } | { append: string };
    type State = { count: number; notes: string[] };
    const edits: Edit[] = [{ set: 4 }, { increment: 3 }, { append: "one" }, { set: 2 },
      { increment: 5 }, { append: "two" }, { increment: 1 }, { set: 8 }, { increment: 4 }];
    const rejected = new Set([3, 5, 7]);
    const apply = (state: State, edit: Edit): State => {
      if ("append" in edit) return { ...state, notes: [...state.notes, edit.append] };
      return { ...state, count: "set" in edit ? edit.set : state.count + edit.increment };
    };
    const initial = { count: 0, notes: [] as string[] };
    const seen: Edit[] = [];
    let base = initial;
    const queue = createIntentQueue<State, Edit>(client, {
      apply,
      async write({ intent, operationId, expectedVersion }) {
        if (rejected.has(seen.push(intent) - 1)) throw new Error("Denied");
        base = apply(base, intent);
        return { operationId, version: expectedVersion + 1, value: base };
      },
    });
    queue.confirm("a", { version: 0, value: initial });
    const view = queue.watch("a");
    for (const edit of edits) queue.enqueue("a", edit);
    for (let step = 0; step <= edits.length; step++) {
      const expected = edits.filter((_, i) => i >= step || !rejected.has(i)).reduce(apply, initial);
      expect(view()?.value).toEqual(expected);
      expect(view()?.failures.map(f => f.intent)).toEqual(edits.filter((_, i) => i < step && rejected.has(i)));
      await Promise.resolve();
    }
    expect(seen).toEqual(edits);
    expect(view()?.confirmed.version).toBe(edits.length - rejected.size);
    client.dispose();
  });

  it("refuses an acknowledgment for another operation or an obsolete revision", async () => {
    const { client } = setup();
    const queue = createIntentQueue<string, string>(client, {
      apply: (_, text) => text,
      async write({ operationId, intent }) {
        return intent === "mismatch"
          ? { operationId: "someone-else", version: 9, value: "wrong" }
          : { operationId, version: 5, value: "stale" };
      },
    });
    queue.confirm("a", { version: 5, value: "original" });
    queue.enqueue("a", "mismatch");
    queue.enqueue("a", "obsolete");
    await Promise.resolve();
    expect(queue.watch("a")()?.value).toBe("obsolete");
    await Promise.resolve();
    expect(queue.watch("a")()?.value).toBe("original");
    expect(queue.watch("a")()?.failures).toHaveLength(2);
    client.dispose();
  });

  it("accepts a typed UIVM action receipt over the in-memory transport", async () => {
    const { client, mem } = setup();
    const edit = defineAction({
      name: "issues.edit",
      input: Schema.Struct({ key: Schema.String, operationId: Schema.String, expectedVersion: Schema.Number, intent: Schema.String }),
      output: Schema.Struct({ operationId: Schema.String, version: Schema.Number, value: Schema.String }),
    });
    const server = createServer({
      transport: mem.server, tables: [], views: [],
      actions: [implementAction(edit, { handler: ({ input }) => {
        if (input.expectedVersion !== 3) throw new Error("Conflict");
        return { operationId: input.operationId, version: 4, value: input.intent.trim() };
      } })],
    });
    const queue = createIntentQueue<string, string>(client, {
      apply: (_, title) => title,
      write: request => client.action(edit, request).settled,
    });
    queue.confirm("a", { version: 3, value: "Original" });
    queue.enqueue("a", " Edited ");
    expect(queue.watch("a")()?.value).toBe(" Edited ");
    await mem.idle();
    expect(queue.watch("a")()).toMatchObject({ value: "Edited", confirmed: { version: 4 }, pending: [] });
    client.dispose();
    server.close();
  });
});
