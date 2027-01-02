// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncResult, Cause, type DeltaFrame } from "@doeixd/uivm-core";
import { and, eq, param, table } from "../src/query.js";
import { fragment, includeFragment } from "../src/fragment.js";
import { view } from "../src/view-builder.js";
import { createClient } from "../src/client.js";
import { createServer } from "../src/server.js";
import { createInMemoryTransport, type ClientMessage } from "../src/transport.js";
import { wrapTransport } from "../src/pipeline/wrap.js";
import { defineBundle } from "../src/pipeline/define-bundle.js";
import { createBundleClient } from "../src/pipeline/bundle-client.js";

const issues = table<{ id: string; project: string; body: string }>("issues");
const comments = table<{ id: string; issue: string; body: string }>("comments");
const thread = fragment(issues, {
  id: true, project: true, body: true,
  comments: includeFragment(fragment(comments, { id: true, issue: true, body: true }), {
    on: (i, c) => eq(i.id, c.issue), orderBy: c => c.id,
  }),
});
const list = view("list", {
  from: { issues }, params: { project: param.string() }, wireProjection: "minimal",
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.project, p.project))
    .select(({ i }) => ({ id: i.id, project: i.project })).orderBy(({ i }) => i.id).limit(3),
});
const detail = view("detail", {
  from: { issues, comments }, params: { group: param.string(), issue: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.project, p.group), eq(i.id, p.issue)))
    .select(({ i }) => thread.select(q, i, t)),
});
const bundle = defineBundle({ list, detail, first: 1 });
const a = { id: "a", project: "p", body: "First" };
const b = { id: "b", project: "p", body: "Second" };
const c = { id: "c", project: "q", body: "Other" };
const note = { id: "n", issue: "a", body: "Thread" };
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.useRealTimers();
});

const projects = table<{ id: string }>("projects");
const project = view("project", {
  from: { projects }, params: { key: param.string() },
  query: (q, t, p) => q.from({ x: t.projects }).where(({ x }) => eq(x.id, p.key))
    .select(({ x }) => ({ id: x.id })),
});

it.each(["cancel", "timeout", "wrong scope", "detail first", "foreground"])(
  "releases both pending children on %s", async scenario => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const chain = defineBundle({ parent: project, list, detail, first: 1 });
    const views = [project, list, detail];
    const mem = createInMemoryTransport();
    const server = createServer({
      transport: mem.server, tables: [projects, issues, comments], views, bundles: [chain],
      initialData: { projects: [{ id: "p" }], issues: [a, b], comments: [note] },
    });
    cleanup.push(() => server.close());
    const replies: ((bad?: boolean) => void)[] = [];
    const binding = createBundleClient(chain, { timeoutMs: 500 });
    const transport = binding.wrap(wrapTransport(mem.client, {
      receive(msg, forward) {
        if (msg.type !== "frame" || !msg.frame.cutId.startsWith("bundle:")) return forward(msg);
        replies.push(bad => forward(bad ? { ...msg, frame: { ...msg.frame,
          deltas: msg.frame.deltas.map(d => ({ ...d, value: AsyncResult.success(c) })) } } : msg));
      },
    }));
    const client = createClient({ views, transport });
    cleanup.push(() => client.dispose());
    binding.bind(client);
    const root = client.mount(project, { params: { [chain.parentId!.key]: ["p"] } });
    await vi.advanceTimersByTimeAsync(10);
    expect(replies).toHaveLength(2);
    expect(binding.pendingPage(list.name, "p")).toBe(true);
    expect(binding.pendingPage(list.name, "q")).toBe(false);
    if (scenario === "cancel") root.dispose();
    if (scenario === "timeout") await vi.advanceTimersByTimeAsync(510);
    if (scenario === "wrong scope") replies[0]!(true);
    if (scenario === "detail first") replies[1]!();
    if (scenario === "foreground") client.mount(list, { params: { [chain.scope.key]: ["p"] } });
    expect(binding.pendingPage(list.name, "p")).toBe(false);
    for (const reply of replies.slice(0, 2)) reply();
    await vi.advanceTimersByTimeAsync(10);
    expect(binding.inspect("p", ["a"]).ready).toEqual([]);
    expect(server.stats().activeCuts).toBe(scenario === "cancel" ? 0 : scenario === "foreground" ? 3 : 1);
  },
);

// Keep the real endpoint and live query graph. Delay only the first child reply.
async function setup(supported = true) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const mem = createInMemoryTransport();
  const server = createServer({
    transport: mem.server, tables: [issues, comments], initialData: { issues: [b, c, a], comments: [note] },
    views: [list, detail], bundles: supported ? [bundle] : [],
  });
  cleanup.push(() => server.close());
  const sent: ClientMessage[] = [];
  const binding = createBundleClient(bundle, { timeoutMs: 2000, ttlMs: 5000 });
  let reply: ((mutate?: (frame: DeltaFrame) => DeltaFrame) => void) | undefined;
  const transport = binding.wrap(wrapTransport(mem.client, {
    send(msg, forward) {
      if (msg.type !== "frame") sent.push(msg);
      forward(msg);
    },
    receive(msg, forward) {
      if (reply || msg.type !== "frame" || !msg.frame.cutId.startsWith("bundle:")) return forward(msg);
      reply = mutate => forward(mutate ? { ...msg, frame: mutate(msg.frame) } : msg);
    },
  }));
  const client = createClient({ transport, views: [list, detail] });
  cleanup.push(() => client.dispose());
  binding.bind(client);
  const parent = client.mount(list, { params: { [bundle.scope.key]: ["p"] } });
  await vi.advanceTimersByTimeAsync(10);
  const request = sent.find(m => m.type === "subscribe" && m.view === "list");
  if (request?.type !== "subscribe" || !request.bundle) throw Error("Missing bundle request");
  const { cutId } = request.bundle;
  expect(request.bundle).toMatchObject({ detail: detail.name, first: 1, maxBytes: bundle.maxBytes });
  expect(parent.loading()).toBe(false);
  expect(parent.values().map(row => row.id)).toEqual(["a", "b"]);
  expect(!!reply).toBe(supported);
  const releaseCount = () => sent.filter(m => m.type === "unsubscribe" && m.cutId === cutId).length;
  const peek = () => client.peekParkedRow(cutId, "a");
  const deliver = async (mutate?: (frame: DeltaFrame) => DeltaFrame) => {
    if (!reply) throw Error("Missing child reply");
    reply(mutate);
    await vi.advanceTimersByTimeAsync(10);
  };
  const exact = async () => {
    const mounted = client.mount(detail, { params: { [bundle.detailScope.key]: ["p"], [bundle.id.key]: ["a"] } });
    await vi.advanceTimersByTimeAsync(10);
    expect(mounted.value("a")).toMatchObject(a);
    expect(mounted.value("a")?.comments.keys()).toEqual(["n"]);
    expect(sent.some(m => m.type === "subscribe" && m.view === "detail")).toBe(true);
    mounted.dispose();
  };
  return { client, binding, parent, server, sent, deliver, releaseCount, peek, exact };
}

describe("live prefix client", () => {
  it("adopts a confirmed child without a second subscribe and releases it on expiry", async () => {
    const h = await setup();
    const inspect = () => h.binding.inspect("p", ["a", "b"]);
    expect(inspect()).toEqual({ ready: [], empty: [], missing: ["a"] });
    expect(h.peek()).toBeUndefined();
    await h.deliver();
    expect(inspect()).toEqual({ ready: ["a"], empty: [], missing: [] });
    expect(h.binding.inspect("q", ["a"]).missing).toEqual(["a"]);
    expect(h.peek()).toMatchObject(a);
    expect((h.peek() as { comments: { keys(): string[] } }).comments.keys()).toEqual(["n"]);
    expect(h.sent.filter(m => m.type === "subscribe")).toHaveLength(1);
    expect(h.server.stats().activeCuts).toBe(2);
    h.binding.cancelPending();
    h.server.update(issues, "a", { ...a, body: "Changed" });
    await vi.advanceTimersByTimeAsync(10);
    expect(h.peek()).toMatchObject({ ...a, body: "Changed" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.peek()).toBeUndefined();
    expect(inspect().missing).toEqual(["a"]);
    expect(h.releaseCount()).toBe(1);
    expect(h.server.stats().activeCuts).toBe(1);
  });

  it("uses exact reads immediately on an unsupported server and expires the pending request", async () => {
    const h = await setup(false);
    await h.exact();
    expect(h.releaseCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.releaseCount()).toBe(1);
    expect(h.peek()).toBeUndefined();
    expect(h.parent.values().map(row => row.id)).toEqual(["a", "b"]);
    expect(h.server.stats().activeCuts).toBe(1);
  });

  it("drops an adopted thread at session reset and ignores a repeated old frame", async () => {
    const h = await setup();
    await h.deliver();
    expect(h.peek()).toMatchObject(a);
    h.client.resetSession();
    expect(h.peek()).toBeUndefined();
    await h.deliver();
    expect(h.peek()).toBeUndefined();
    expect(h.releaseCount()).toBe(1);
    await h.exact();
  });

  it.each(["cancel", "timeout", "params", "dispose", "reset"] as const)(
    "ignores a delayed reply after %s and releases its cut once", async mode => {
      const h = await setup();
      switch (mode) {
        case "cancel": h.binding.cancelPending(); h.binding.cancelPending(); break;
        case "timeout":
          await vi.advanceTimersByTimeAsync(1989);
          expect(h.releaseCount()).toBe(0);
          await vi.advanceTimersByTimeAsync(1);
          break;
        case "params": h.parent.updateParams({ [bundle.scope.key]: ["q"] }); break;
        case "dispose": h.parent.dispose(); break;
        case "reset": h.client.resetSession(); break;
      }
      expect(h.releaseCount()).toBe(1);
      await h.deliver();
      await vi.advanceTimersByTimeAsync(2100);
      expect(h.peek()).toBeUndefined();
      expect(h.releaseCount()).toBe(1);
      expect(h.server.stats().activeCuts).toBe(mode === "dispose" ? 0 : 1);
      if (mode === "params") expect(h.parent.values().map(row => row.id)).toEqual(["c"]);
      await h.exact();
    });

  it.each(["scope", "path", "partial", "epoch", "failure", "waiting", "duplicate", "overflow", "orphan", "relation"] as const)(
    "rejects invalid frames (%s) and permits exact fallback", async mode => {
      const h = await setup();
      await h.deliver(frame => {
        const row = frame.deltas.find(delta => delta.path.length === 1)!;
        const child = frame.deltas.find(delta => delta.path.length === 3)!;
        switch (mode) {
          case "overflow": return { ...frame, deltas: [row, { ...row, path: ["b"], value: AsyncResult.success(b) }] };
          case "orphan": return { ...frame, deltas: [row, { ...child, value: AsyncResult.success({ ...note, issue: "b" }) }] };
          case "relation": return { ...frame, deltas: [row, { ...child, path: ["a", "unknown", "n"] }] };
          case "partial": return { ...frame, hasMore: true };
          case "epoch": return { ...frame, paramEpoch: 1 };
          case "duplicate": return { ...frame, deltas: [row, row] };
          case "path": return { ...frame, deltas: [{ ...row, path: ["wrong"] }] };
          case "failure": return { ...frame, deltas: [{ ...row, value: AsyncResult.failure(Cause.fail("denied")) }] };
          case "waiting": return { ...frame, deltas: [{ ...row, value: AsyncResult.success(a, { waiting: true }) }] };
          case "scope": return { ...frame, deltas: [{ ...row, value: AsyncResult.success({ ...a, project: "q" }) }] };
        }
      });
      expect(h.peek()).toBeUndefined();
      expect(h.releaseCount()).toBe(1);
      expect(h.server.stats().activeCuts).toBe(1);
      await h.exact();
    });
});
