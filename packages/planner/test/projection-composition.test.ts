import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { parseDeltaFrame, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import { createBinaryCodec } from "../src/codecs/binary.js";
import { atomic, defineDb, server } from "../src/index.js";
import { createProjectionReuse } from "../src/projection-wire.js";
import { decodeClientMessage } from "../src/protocol/messages.js";
import { eq, param, table } from "../src/query.js";
import { createMemoryHarness } from "../src/testing.js";
import type { ClientMessage } from "../src/transport.js";
import { view } from "../src/view-builder.js";

type Issue = { id: string; title: string; priority: string; assignee: string | null; description: string };
type Subscribe = Extract<ClientMessage, { type: "subscribe" }>;
const issues = table<Issue>("issues");
const identity = view("identity", {
  from: { issues },
  query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, title: i.title })),
});
const metadata = view("metadata", {
  from: { issues },
  query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, priority: i.priority })),
});
const assignment = view("assignment", {
  from: { issues },
  query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, assignee: i.assignee })),
});
const aliased = view("aliased", {
  from: { issues },
  query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, title: i.description })),
});
const detail = view("detail", {
  from: { issues }, params: { id: param.string() },
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.id, p.id))
    .select(({ i }) => ({ id: i.id, title: i.title, priority: i.priority, assignee: i.assignee, description: i.description })),
});
const issue: Issue = { id: "42", title: "Fix login ".repeat(512), priority: "high", assignee: null, description: "Body" };
const params = { id: "42" };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); });

async function fixture(options: {
  binary?: boolean; baseline?: boolean; scoped?: boolean; small?: boolean; hold?: boolean; mixed?: boolean;
  title?: string;
  transform?: (s: Subscribe) => Subscribe;
} = {}) {
  const reuse = createProjectionReuse([], { compose: [{ sources: [identity, metadata, assignment, aliased], target: detail }] });
  const h = createMemoryHarness({
    views: [identity, metadata, assignment, detail, aliased], tables: [issues],
    initialData: { issues: [{ ...issue, title: options.title ?? (options.small ? "Fix login" : issue.title) }] },
    client: { projectionReuse: reuse },
    server: {
      ...(!options.baseline ? { projectionReuse: reuse } : {}),
      ...(options.scoped ? { scope: () => () => true } : {}),
    },
  });
  cleanup.push(() => h.dispose());
  const codec = options.binary ? createBinaryCodec() : undefined;
  const requests: Subscribe[] = [];
  const frames: DeltaFrame[] = [];
  const send = h.transport.client.send;
  const deliver = h.transport.server.send;
  let held: DeltaFrame | undefined;
  h.transport.client.send = message => {
    if (message.type !== "subscribe") return send(message);
    const request = message.view === detail.name && options.transform ? options.transform(message) : message;
    const packet = codec?.decode(codec.encode({ kind: "message", message: request }));
    const parsed = packet?.kind === "message" ? packet.message : decodeClientMessage(JSON.parse(JSON.stringify(request)));
    if (parsed.type !== "subscribe") throw new Error("expected subscribe");
    requests.push(parsed);
    send(parsed);
  };
  h.transport.server.send = message => {
    if (message.type !== "frame") return deliver(message);
    const packet = codec?.decode(codec.encode({ kind: "message", message }));
    const frame = packet?.kind === "message" && packet.message.type === "frame" ? packet.message.frame
      : parseDeltaFrame(stringifyDeltaFrame(message.frame));
    // Hold a donor at the old revision while the remaining sources catch up.
    if (options.mixed && frame.watermark > 0n && frame.cutId === requests.find(r => r.view === "identity")?.cutId) return;
    frames.push(frame);
    if (options.hold && frame.deltas[0]?.path[1] === "@compose") held = frame;
    else deliver({ type: "frame", frame });
  };
  const a = h.client.mount(identity);
  await h.flush();
  if (options.mixed) {
    await h.client.tx.patch(issues, "42", { description: "New body" }).settled;
    await h.flush();
  }
  const b = h.client.mount(metadata);
  h.client.mount(assignment);
  h.client.mount(aliased);
  await h.flush();
  return {
    ...h, a, b, frames,
    requests: () => requests.filter(r => r.view === "detail"),
    open: () => h.client.mount(detail, { params }),
    release() {
      if (!held) throw new Error("no held frame");
      deliver({ type: "frame", frame: held });
    },
    bytes: () => frames.reduce((sum, f) => sum + stringifyDeltaFrame(f).length, JSON.stringify(requests).length),
  };
}

describe("projection composition", () => {
  it.each(["headline", ""] as const)("maps alias %j through the preview, wire and exact select", async alias => {
    const labels = view("labels", {
      from: { issues },
      query: (q, t) => q.from({ i: t.issues }).select(({ i }) => ({ id: i.id, caption: i.title })),
    });
    const article = view("article", {
      from: { issues }, params: { id: param.string() },
      query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.id, p.id))
        .select(({ i }) => ({ id: i.id, [alias]: i.title, rank: i.priority, body: i.description })),
    });
    const projectionReuse = createProjectionReuse([], { compose: [{ sources: [labels, metadata], target: article }] });
    const h = createMemoryHarness({
      views: [labels, metadata, article], tables: [issues], initialData: { issues: [issue] },
      client: { projectionReuse }, server: { projectionReuse },
    });
    cleanup.push(() => h.dispose());
    const frames: DeltaFrame[] = [];
    const send = h.transport.server.send;
    h.transport.server.send = msg => {
      if (msg.type === "frame") frames.push(msg.frame);
      send(msg);
    };
    h.client.mount(labels);
    h.client.mount(metadata);
    await h.flush();
    expect(h.client.coverage(article, params)).toMatchObject({
      preview: { id: "42", [alias]: issue.title, rank: "high" }, missing: ["body"],
      fieldSources: { [alias]: { view: "labels" }, rank: { view: "metadata" } },
    });
    const actual = h.client.mount(article, { params });
    await h.flush();
    const frame = frames.find(f => f.cutId === actual.cutId)!;
    expect(frame.deltas[0]?.path).toEqual(["42", "@compose", "title", "priority"]);
    expect(stringifyDeltaFrame(frame)).not.toContain(issue.title);
    expect(actual.first()).toEqual({ id: "42", [alias]: issue.title, rank: "high", body: "Body" });
    await h.client.tx.patch(issues, "42", { title: "New headline" }).settled;
    await h.flush();
    expect(actual.first()?.[alias]).toEqual("New headline");
  });

  it("keeps duplicate target aliases and deceptive source names on the exact path", async () => {
    const duplicate = view("duplicate", {
      from: { issues }, params: { id: param.string() },
      query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.id, p.id))
        .select(({ i }) => ({ id: i.id, title: i.title, headline: i.title })),
    });
    const projectionReuse = createProjectionReuse([], { compose: [
      { sources: [identity], target: duplicate },
      { sources: [aliased], target: detail },
    ] });
    const h = createMemoryHarness({
      views: [identity, aliased, duplicate, detail], tables: [issues], initialData: { issues: [issue] },
      client: { projectionReuse }, server: { projectionReuse },
    });
    cleanup.push(() => h.dispose());
    h.client.mount(identity);
    h.client.mount(aliased);
    await h.flush();
    expect(h.client.coverage(duplicate, params).preview).toBeUndefined();
    expect(h.client.coverage(detail, params).preview).toBeUndefined();
    const a = h.client.mount(duplicate, { params });
    const b = h.client.mount(detail, { params });
    await h.flush();
    expect(a.first()).toMatchObject({ title: issue.title, headline: issue.title });
    expect(b.first()).toEqual(issue);
  });

  it("provides a passive, typed, partial read from compatible sources including a real null", async () => {
    const h = await fixture({ small: true });
    const before = h.client.activeCuts();
    const covered = h.client.coverage(detail, params);
    expectTypeOf(covered.preview).toEqualTypeOf<Readonly<Partial<Issue>> | undefined>();
    expect(covered).toMatchObject({
      state: "partial", source: "composition", editable: false, missing: ["description"],
      fieldSources: { title: { view: "identity" }, priority: { view: "metadata" }, assignee: { view: "assignment" } },
    });
    expect(covered.preview).toEqual({ id: "42", title: "Fix login", priority: "high", assignee: null });
    expect(Object.isFrozen(covered.preview)).toBe(true);
    expect(h.client.coverage(detail, { id: "other" }).preview).toBeUndefined();
    expect(h.client.activeCuts()).toBe(before);
    const target = h.open();
    await h.flush();
    expect(h.requests()[0]?.projectionReuse).toBeUndefined();
    expect(target.first()?.description).toBe("Body");
  });

  it("retains a useful subset when all donor references together would cost too much", async () => {
    const title = "m".repeat(640);
    const h = await fixture({ title, hold: true });
    expect(h.client.coverage(detail, params).preview).toMatchObject({ title, priority: "high", assignee: null });
    const target = h.open();
    await h.flush();
    expect(h.requests()[0]?.projectionReuse?.parts?.map(part => part.fields)).toEqual([["title"]]);
    h.b.dispose();
    h.release();
    await h.flush();
    expect(h.requests()).toHaveLength(1);
    expect(target.first()).toEqual({ ...issue, title });
  });

  it.each([false, true])("reconstructs the authorized first row and keeps live updates (binary %s)", async binary => {
    const h = await fixture({ binary });
    const control = await fixture({ binary, baseline: true });
    const target = h.open();
    const expected = control.open();
    await h.flush();
    await control.flush();
    expect(h.requests()[0]?.projectionReuse?.parts).toHaveLength(3);
    const frame = h.frames.find(f => f.cutId === target.cutId)!;
    expect(frame.deltas[0]?.path).toEqual(["42", "@compose", "title", "priority", "assignee"]);
    expect(stringifyDeltaFrame(frame)).not.toContain(issue.title);
    expect(target.first()).toEqual(expected.first());
    expect(control.bytes() - h.bytes()).toBeGreaterThan(3000);
    expect(h.client.coverage(detail, params)).toMatchObject({ source: "exact", state: "complete" });
    await h.client.tx.patch(issues, "42", { priority: "low" }).settled;
    await h.flush();
    expect(target.first()?.priority).toBe("low");
  });

  it.each([{ baseline: true }, { scoped: true }, { mixed: true }])("rejects unproven source sets %o", async options => {
    const h = await fixture(options);
    expect(h.client.coverage(detail, params).preview).toBeUndefined();
    const target = h.open();
    await h.flush();
    expect(h.requests()[0]?.projectionReuse?.parts).toBeUndefined();
    expect(target.first()?.description).toBe(options.mixed ? "New body" : "Body");
  });

  it("does not combine pending overlays with confirmed rows", async () => {
    const h = await fixture();
    h.client.tx.patch(issues, "42", { title: "pending" });
    expect(h.client.coverage(detail, params).preview).toBeUndefined();
    await h.flush();
    h.client.resetSession();
    expect(h.client.coverage(detail, params).preview).toBeUndefined();
  });

  it("withdraws the whole preview until the last atomic inclusion arrives, even after acknowledgement", async () => {
    const db = defineDb({
      counters: server<{ id: string; count: number; title: string }>({ key: "id" })
        .withAtomic({ count: atomic.integer({ min: 0, max: 100, maxStep: 10 }) }),
    });
    const { counters } = db.tables;
    const titles = view("titles", {
      from: { counters },
      query: (q, t) => q.from({ c: t.counters }).select(({ c }) => ({ id: c.id, title: c.title })),
    });
    const counts = view("counts", {
      from: { counters },
      query: (q, t) => q.from({ c: t.counters }).select(({ c }) => ({ id: c.id, count: c.count })),
    });
    const target = view("counter", {
      from: { counters }, params: { id: param.string() },
      query: (q, t, p) => q.from({ c: t.counters }).where(({ c }) => eq(c.id, p.id))
        .select(({ c }) => ({ id: c.id, title: c.title, count: c.count })),
    });
    const projectionReuse = createProjectionReuse([], { compose: [{ sources: [titles, counts], target }] });
    const h = createMemoryHarness({
      tables: db, views: [titles, counts, target], initialData: { counters: [{ id: "42", count: 5, title: issue.title }] },
      client: { projectionReuse }, server: { projectionReuse },
    });
    cleanup.push(() => h.dispose());
    const first = h.client.mount(titles);
    const second = h.client.mount(counts);
    await h.flush();
    const coverage = () => h.client.coverage(target, params);
    expect(coverage().preview?.count).toBe(5);
    const send = h.transport.server.send;
    const held: DeltaFrame[] = [];
    h.transport.server.send = message => {
      if (message.type === "frame" && message.frame.cutId === second.cutId) held.push(message.frame);
      else send(message);
    };
    const tx = h.client.tx.atomic(counters, "42", { count: atomic.add(1) });
    expect(coverage().preview).toBeUndefined();
    await tx.settled;
    await h.flush();
    expect(held).toHaveLength(1);
    expect(h.client.pendingMutations()).toBe(0);
    expect(second.value("42")?.count).toBe(6);
    expect(first.value("42")?.title).toBe(issue.title);
    expect(coverage().preview).toBeUndefined();
    const requests: Subscribe[] = [];
    const request = h.transport.client.send;
    h.transport.client.send = msg => {
      if (msg.type === "subscribe") requests.push(msg);
      request(msg);
    };
    const exact = h.client.mount(target, { params });
    expect(requests[0]?.projectionReuse).toBeUndefined();
    send({ type: "frame", frame: held[0]! });
    await h.flush();
    expect(exact.first()?.count).toBe(6);
    exact.dispose();
    expect(coverage().preview?.count).toBe(6);
  });

  it("agrees with full execution across updates, null values and reordered mounts", async () => {
    const h = await fixture();
    const control = await fixture({ baseline: true });
    let seed = 42;
    const next = () => (seed = (1664525 * seed + 1013904223) >>> 0);
    for (let i = 0; i < 12; i++) {
      const change = {
        title: next() % 3 ? issue.title + i : "short",
        assignee: next() % 3 ? "Patrick" : null,
        priority: String(next() % 5),
        description: String(next()),
      };
      for (const env of [h, control]) {
        await env.client.tx.patch(issues, "42", change).settled;
        await env.flush();
      }
      const actual = h.open();
      const expected = control.open();
      await h.flush();
      await control.flush();
      expect(actual.first()).toEqual(expected.first());
      actual.dispose();
      expected.dispose();
      if (next() % 3 === 0) {
        h.b.dispose();
        h.b = h.client.mount(metadata);
        await h.flush();
      }
    }
  });

  it("falls back to the full target when a field mask is incompatible", async () => {
    const h = await fixture({ transform: r => ({ ...r, projectionReuse: {
      ...r.projectionReuse, parts: r.projectionReuse?.parts?.map(p => ({ ...p, fields: ["description"] })),
    } }) });
    const target = h.open();
    await h.flush();
    expect(h.frames.find(f => f.cutId === target.cutId)?.deltas[0]?.path).toEqual(["42"]);
    expect(target.first()).toEqual(issue);
  });

  it("discards every field and retries only once after a donor disappears", async () => {
    const h = await fixture({ hold: true });
    const target = h.open();
    await h.flush();
    h.b.dispose();
    expect(h.client.coverage(detail, params).preview?.priority).toBeUndefined();
    expect(target.first()).toBeUndefined();
    h.release();
    await h.flush();
    expect(h.requests()).toHaveLength(2);
    expect(h.requests()[1]?.projectionReuse).toBeUndefined();
    expect(target.first()).toEqual(issue);
  });
});
