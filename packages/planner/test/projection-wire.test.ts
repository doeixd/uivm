import { afterEach, describe, expect, it } from "vitest";
import { parseDeltaFrame, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import { createBinaryCodec } from "../src/codecs/binary.js";
import { fragment, includeFragment } from "../src/fragment.js";
import { defineListDetail } from "../src/list-detail.js";
import { createProjectionReuse } from "../src/projection-wire.js";
import { decodeClientMessage } from "../src/protocol/messages.js";
import { and, eq, param, table } from "../src/query.js";
import { createMemoryHarness } from "../src/testing.js";
import type { ClientMessage } from "../src/transport.js";
import { view } from "../src/view-builder.js";

type Issue = { id: string; projectId: string; title: string; description: string };
type Subscribe = Extract<ClientMessage, { type: "subscribe" }>;
const issues = table<Issue>("issues");
const header = fragment(issues, { id: true, projectId: true, title: true });
const full = header.extend({ description: true });
const list = view("projectIssues", {
  from: { issues }, params: { projectId: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => eq(i.projectId, p.projectId))
    .select(({ i }) => header.select(q, i, t)).limit(25),
});
const detail = view("issueDetail", {
  from: { issues }, params: { projectId: param.string(), issueId: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
    .select(({ i }) => full.select(q, i, t)),
});
const nav = defineListDetail({
  list, detail, preview: "auto",
  params: row => ({ projectId: row.projectId, issueId: row.id }),
});
const issue: Issue = { id: "a", projectId: "p", title: "Long title ".repeat(256), description: "Body" };
const params = nav.params(issue);
const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).byteLength;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
});

async function fixture(opts: {
  client?: boolean;
  server?: boolean;
  scoped?: boolean;
  transform?: (subscribe: Subscribe) => Subscribe;
  title?: string;
  binary?: boolean;
} = {}) {
  const projectionReuse = createProjectionReuse([nav]);
  const codec = opts.binary ? createBinaryCodec() : undefined;
  const h = createMemoryHarness({
    views: [list, detail], tables: [issues],
    initialData: { issues: [{ ...issue, title: opts.title ?? issue.title }] },
    client: opts.client === false ? {} : { projectionReuse },
    server: {
      ...(opts.server === false ? {} : { projectionReuse }),
      ...(opts.scoped ? { scope: () => (row: Readonly<Record<string, unknown>>) => row.projectId === "p" } : {}),
    },
  });
  cleanups.push(() => h.dispose());
  const requests: Subscribe[] = [];
  const frames: DeltaFrame[] = [];
  const deliver = h.transport.server.send;
  const send = h.transport.client.send;
  let withheld: DeltaFrame | undefined;
  let holdNext = false;
  // Exercise both wire codecs even though the harness normally passes object references.
  h.transport.client.send = message => {
    if (message.type !== "subscribe") return send(message);
    const request = message.view === detail.name && opts.transform ? opts.transform(message) : message;
    const packet = codec?.decode(codec.encode({ kind: "message", message: request }));
    const parsed = packet?.kind === "message" ? packet.message : decodeClientMessage(JSON.parse(JSON.stringify(request)));
    if (parsed.type !== "subscribe") throw new Error("Expected subscription");
    requests.push(parsed);
    send(parsed);
  };
  h.transport.server.send = message => {
    if (message.type !== "frame") return deliver(message);
    const packet = codec?.decode(codec.encode({ kind: "message", message }));
    const frame = packet?.kind === "message" && packet.message.type === "frame"
      ? packet.message.frame : parseDeltaFrame(stringifyDeltaFrame(message.frame));
    // Keep a separate copy because client reconstruction must not affect wire accounting.
    frames.push(parseDeltaFrame(stringifyDeltaFrame(frame)));
    if (holdNext && frame.deltas.some(d => d.path[1] === "@reuse")) {
      withheld = frame;
      holdNext = false;
    } else deliver({ type: "frame", frame });
  };
  const source = h.client.mount(list, { params: { projectId: issue.projectId } });
  await h.flush();
  expect(source.value("a")?.title).toBe(opts.title ?? issue.title);
  const sourceRevision = frames.find(f => f.cutId === source.cutId)?.projectionRevision;
  const detailRequests = () => requests.filter(s => s.view === detail.name);
  const detailFrames = () => frames.filter(f => detailRequests().some(s => s.cutId === f.cutId));
  return {
    ...h, source, sourceRevision, detailRequests, detailFrames,
    open: (projectId = issue.projectId) => h.client.mount(detail, { params: { ...params, projectId } }),
    holdComplement() { holdNext = true; },
    deliverComplement() {
      if (!withheld) throw new Error("Expected an in-flight complement");
      deliver({ type: "frame", frame: withheld });
      withheld = undefined;
    },
    // Include subscription hints, source revision metadata and frame envelopes.
    bytes: () => requests.reduce((total, s) => total + byteLength(JSON.stringify(s)), 0) +
      frames.reduce((total, frame) => total + byteLength('{"type":"frame","frame":' + stringifyDeltaFrame(frame) + '}'), 0),
  };
}

function expectFull(frames: DeltaFrame[]) {
  expect(frames.flatMap(f => f.deltas).some(d => d.path[1] === "@reuse")).toBe(false);
  expect(frames.some(f => stringifyDeltaFrame(f).includes(issue.title))).toBe(true);
}

describe("negotiated projection complements", () => {
  it("reconstructs a complete detail result atomically, saves measured bytes and keeps the target live", async () => {
    const baseline = await fixture({ client: false, server: false });
    const regular = baseline.open();
    await baseline.flush();
    const h = await fixture();
    const target = h.open();
    const observed: unknown[] = [];
    target.rows.subscribe(() => observed.push(target.value("a")));
    await h.flush();

    expect(h.sourceRevision).toBeTruthy();
    expect(h.detailRequests()).toHaveLength(1);
    expect(h.detailRequests()[0]?.projectionReuse).toMatchObject({
      source: h.source.cutId, revision: h.sourceRevision, key: issue.id,
    });
    const delta = h.detailFrames().flatMap(f => f.deltas).find(d => d.path[1] === "@reuse");
    expect(delta?.path.slice(0, 3)).toEqual([issue.id, "@reuse", h.sourceRevision]);
    expect(delta?.path.slice(3)).toContain("title");
    expect(h.detailFrames().some(f => stringifyDeltaFrame(f).includes(issue.title))).toBe(false);
    expect(regular.first()).toMatchObject(issue);
    expect(target.first()).toEqual(regular.first());
    expect(observed.length).toBeGreaterThan(0);
    for (const value of observed) expect(value).toMatchObject(issue);
    const normalBytes = baseline.bytes();
    const optimizedBytes = h.bytes();
    expect(normalBytes - optimizedBytes, `Full ${normalBytes} B, negotiated ${optimizedBytes} B`).toBeGreaterThan(2000);

    h.source.dispose();
    await h.client.tx.update(issues, issue.id, old => ({ ...old, title: "Changed" })).settled;
    await h.flush();
    expect(target.first()).toMatchObject({ ...issue, title: "Changed" });
  });

  it("retries once with a full subscription when the source is evicted in flight", async () => {
    const h = await fixture();
    h.holdComplement();
    const target = h.open();
    const observed: unknown[] = [];
    target.rows.subscribe(() => observed.push(target.first()));
    await h.flush();
    expect(target.loading()).toBe(true);
    h.source.dispose();
    await h.flush();
    h.deliverComplement();
    await h.flush();
    expect(h.detailRequests()).toHaveLength(2);
    expect(h.detailRequests()[1]?.projectionReuse?.source).toBeUndefined();
    expect(target.first()).toMatchObject(issue);
    for (const value of observed) expect(value).toMatchObject(issue);
    expect(h.client.inspect().activeCuts).toHaveLength(1);
  });

  it.each([
    { client: true, server: false },
    { client: false, server: true },
    { client: true, server: true, scoped: true },
  ])("sends full detail when negotiation or authorization is unavailable %o", async opts => {
    const h = await fixture(opts);
    const target = h.open();
    await h.flush();
    expect(h.sourceRevision).toBeUndefined();
    expect(target.first()).toMatchObject(issue);
    expectFull(h.detailFrames());
  });

  it("sends a canonical row for a stale baseline revision", async () => {
    const h = await fixture({
      transform: message => ({ ...message, projectionReuse: { ...message.projectionReuse, revision: "stale" } }),
    });
    const target = h.open();
    await h.flush();
    expect(h.detailRequests()[0]?.projectionReuse?.key).toBe(issue.id);
    expectFull(h.detailFrames());
    expect(target.first()).toMatchObject(issue);
  });

  it("round trips a negotiated snapshot through the binary transport codec", async () => {
    const h = await fixture({ binary: true });
    const target = h.open();
    await h.flush();
    expect(h.detailFrames()[0]?.deltas[0]?.path[1]).toBe("@reuse");
    expect(target.first()).toMatchObject(issue);
  });

  it("discards an entire in-flight complement when coverage is cleared", async () => {
    const h = await fixture();
    h.holdComplement();
    const target = h.open();
    await h.flush();
    h.client.clearPreviews();
    h.deliverComplement();
    await h.flush();
    expect(h.detailRequests()).toHaveLength(2);
    expect(target.first()).toMatchObject(issue);
    expect(h.detailRequests()[1]?.paramEpoch).toBeGreaterThan(h.detailRequests()[0]?.paramEpoch ?? 0);
  });

  it("compares confirmed target values across repeated source changes and full-fallback replies", async () => {
    const h = await fixture();
    const control = await fixture({ client: false, server: false });
    for (let i = 0; i < 12; i++) {
      const title = i % 3 ? issue.title + i : "Short";
      for (const f of [h, control]) {
        await f.client.tx.update(issues, issue.id, row => ({ ...row, title, description: String(i) })).settled;
        await f.flush();
      }
      const actual = h.open();
      const expected = control.open();
      await Promise.all([h.flush(), control.flush()]);
      expect(actual.first()).toEqual(expected.first());
      expect(actual.first()?.title).toBe(title);
      actual.dispose();
      expected.dispose();
    }
    expect(h.detailFrames().filter(f => f.deltas.some(d => d.path[1] === "@reuse"))).toHaveLength(8);
  });

  it("preserves complete live child ordering on a compressed detail", async () => {
    const comments = table<{ id: string; issueId: string; body: string }>("comments");
    const thread = full.extend({
      comments: includeFragment(fragment(comments, { id: true, issueId: true, body: true }), {
        on: (parent, child) => eq(child.issueId, parent.id),
        orderBy: child => child.id,
      }),
    });
    const threaded = view("thread", {
      from: { issues, comments }, params: { issueId: param.string(), projectId: param.string() },
      query: (q, t, p) => q.from({ i: t.issues })
        .where(({ i }) => and(eq(i.id, p.issueId), eq(i.projectId, p.projectId)))
        .select(({ i }) => thread.select(q, i, t)),
    });
    const projectionReuse = createProjectionReuse([defineListDetail({
      list, detail: threaded, params: nav.params, preview: "auto",
    })]);
    const h = createMemoryHarness({
      views: [list, threaded], tables: [issues, comments],
      initialData: { issues: [issue], comments: [
        { id: "b", issueId: issue.id, body: "Second" },
        { id: "a", issueId: issue.id, body: "First" },
        { id: "x", issueId: "other", body: "Other issue" },
      ] },
      client: { projectionReuse }, server: { projectionReuse },
    });
    cleanups.push(() => h.dispose());
    const source = h.client.mount(list, { params: { projectId: "p" } });
    await h.flush();
    let compressed = false;
    const send = h.transport.server.send;
    h.transport.server.send = message => {
      if (message.type === "frame" && message.frame.deltas[0]?.path[1] === "@reuse") compressed = true;
      send(message);
    };
    const mounted = h.client.mount(threaded, { params });
    await h.flush();
    expect(compressed).toBe(true);
    expect(mounted.first()?.title).toBe(issue.title);
    expect(mounted.first()?.comments.keys()).toEqual(["a", "b"]);
    source.dispose();
    h.server.insert(comments, { id: "c", issueId: issue.id, body: "Third" });
    await h.flush();
    expect(mounted.first()?.comments.keys()).toEqual(["a", "b", "c"]);
  });

  it("avoids hints and complements for short strings", async () => {
    const h = await fixture({ title: "Small" });
    const target = h.open();
    await h.flush();
    expect(h.detailRequests()[0]?.projectionReuse).toBeUndefined();
    expect(h.detailFrames().some(f => stringifyDeltaFrame(f).includes("Small"))).toBe(true);
    expect(target.first()).toMatchObject({ ...issue, title: "Small" });
  });

  it("checks target membership before honoring an otherwise valid source hint", async () => {
    const h = await fixture({
      transform: message => ({ ...message, projectionReuse: {
        source: h.source.cutId, revision: h.sourceRevision, key: issue.id,
      } }),
    });
    const target = h.open("other");
    await h.flush();
    expect(target.loading()).toBe(false);
    expect(target.first()).toBeUndefined();
    expect(h.detailFrames().flatMap(f => f.deltas)).toEqual([]);
  });
});
