import { expect, it } from "vitest";
import { stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import { and, eq, param, table } from "../src/query.js";
import { fragment, includeFragment } from "../src/fragment.js";
import { view } from "../src/view-builder.js";
import { defineBundle } from "../src/pipeline/define-bundle.js";
import { createServer } from "../src/server.js";
import { TRANSPORT_ROUTING } from "../src/transport-internal.js";
import type { ClientMessage, ServerTransportRouting, Transport } from "../src/transport.js";

const issues = table<{ id: string; project: string; created: number }>("issues");
const comments = table<{ id: string; parent: string }>("comments");
const header = fragment(issues, { id: true, project: true, created: true });
const thread = header.extend({
  comments: includeFragment(fragment(comments, { id: true, parent: true }), {
    on: (i, c) => eq(i.id, c.parent), orderBy: c => c.id,
  }),
});
const list = view("list", {
  from: { issues }, params: { project: param.string() },
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.project, p.project))
    .select(({ i }) => header.select(q, i, t))
    .orderBy(({ i }) => i.created, "desc").orderBy(({ i }) => i.id, "asc").limit(3),
});
const detail = view("detail", {
  from: { issues, comments }, params: { group: param.string(), issue: param.string() },
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.project, p.group), eq(i.id, p.issue)))
    .select(({ i }) => thread.select(q, i, t)),
});
const child = "bundle:group";
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function setup(maxBytes?: number, options: { maxQueueSize?: number; onFrame?: (id: string) => void } = {}) {
  const bundle = defineBundle({ list, detail, first: 2, maxBytes });
  const frames: Array<{ owner?: string; frame: DeltaFrame }> = [];
  let owner = "reader";
  let send!: (msg: ClientMessage) => void;
  let disconnect!: (conn: string) => void;
  const transport: Transport & { [TRANSPORT_ROUTING]: ServerTransportRouting } = {
    send() { throw Error("Requires routing"); },
    onMessage(receive) { send = receive; return () => {}; },
    [TRANSPORT_ROUTING]: {
      getCurrentConnId: () => owner,
      getCurrentSession: () => owner,
      onConnectionClose(fn) { disconnect = fn; return () => {}; },
      closeConnection(id) { disconnect(id); },
      sendTo(owner, msg) {
        if (msg.type !== "frame") return;
        options.onFrame?.(msg.frame.cutId);
        frames.push({ owner, frame: msg.frame });
      },
    },
  };
  const server = createServer({
    views: [list, detail], tables: [issues, comments], transport, bundles: [bundle],
    scheduler: { maxBackgroundQueries: 2, maxBackgroundQueriesPerClient: 1 },
    ...(options.maxQueueSize !== undefined && { maxQueueSize: options.maxQueueSize }),
    scope: ({ session }) => row => session === "admin" || row.id !== "secret",
    initialData: {
      issues: [
        { id: "c", project: "p", created: 0 }, { id: "b", project: "p", created: 2 },
        { id: "a", project: "p", created: 2 }, { id: "secret", project: "p", created: 3 },
        { id: "wrong-project", project: "other", created: 4 },
      ],
      comments: [{ id: "secret", parent: "a" }, { id: "public", parent: "a" }],
    },
  });
  const parent = { type: "subscribe", view: list.name, cutId: "parent",
    params: { [bundle.scope.key]: ["p"] }, bundle: { cutId: child, detail: detail.name } } as const;
  return { server, frames, parent, send, disconnect, switchOwner() { owner = "admin"; } };
}

it("dispatches one ordered group in the original connection scope with independently scoped comments", async () => {
  const h = setup();
  try {
    h.send(h.parent);
    h.switchOwner();
    await tick();
    expect(h.frames.map(f => [f.owner, f.frame.cutId])).toEqual([["reader", "parent"], ["reader", child]]);
    expect(h.frames[1]!.frame.deltas.map(d => d.path)).toEqual(expect.arrayContaining([
      ["a"], ["b"], ["a", "comments", "public"],
    ]));
    expect(h.frames[1]!.frame.deltas).toHaveLength(3);
    expect(h.server.stats().activeCuts).toBe(2);
    h.disconnect("reader");
    expect(h.server.stats().activeCuts).toBe(0);
  } finally { h.server.close(); }
});

it("keeps child updates alive after handoff and tears them down independently", async () => {
  const h = setup();
  try {
    h.send(h.parent);
    await tick();
    h.send({ type: "unsubscribe", cutId: "parent" });
    expect(h.server.stats().activeCuts).toBe(1);
    h.server.insert(comments, { id: "new", parent: "b" });
    await tick();
    expect(h.frames.at(-1)?.frame.deltas.map(d => d.path)).toContainEqual(["b", "comments", "new"]);
    h.send({ type: "unsubscribe", cutId: child });
    expect(h.server.stats().activeCuts).toBe(0);
  } finally { h.server.close(); }
});

it.each(["parent", child])("cancels pending dispatch when %s leaves before delivery", async cutId => {
  const h = setup();
  try {
    h.send(h.parent);
    h.send({ type: "unsubscribe", cutId });
    await tick();
    expect(h.frames.some(f => f.frame.cutId === child)).toBe(false);
    expect(h.server.stats().subscribeCount).toBe(1);
  } finally { h.server.close(); }
});

it("drops an oversized child without publishing an incomplete snapshot or retaining a subscription", async () => {
  const h = setup(1);
  try {
    h.send(h.parent);
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent"]);
    expect(h.server.stats()).toMatchObject({ activeCuts: 1, subscribeCount: 2 });
  } finally { h.server.close(); }
});

it("skips a large thread as a unit and streams updates only for retained members", async () => {
  const h = setup(2048);
  try {
    h.server.insert(comments, { id: "雪".repeat(900), parent: "a" });
    h.send(h.parent);
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent", child]);
    expect(h.frames[1]!.frame.deltas.map(d => d.path)).toEqual([["b"]]);
    expect(h.server.stats()).toMatchObject({ activeCuts: 2, subscribeCount: 3 });
    h.send({ type: "unsubscribe", cutId: "parent" });
    h.server.insert(comments, { id: "excluded", parent: "a" });
    h.server.insert(comments, { id: "included", parent: "b" });
    await tick();
    expect(h.frames.slice(2).flatMap(f => f.frame.deltas.map(d => d.path)))
      .toEqual([["b", "comments", "included"]]);
    h.disconnect("reader");
    expect(h.server.stats().activeCuts).toBe(0);
  } finally { h.server.close(); }
});

it("fits a complete thread at the exact encoded byte boundary and honors only in-page selection", async () => {
  const reference = setup();
  let bytes: number;
  try {
    reference.send({ ...reference.parent, bundle: { ...reference.parent.bundle, first: 1 } });
    await tick();
    bytes = new TextEncoder().encode(stringifyDeltaFrame(reference.frames[1]!.frame)).length;
  } finally { reference.server.close(); }
  for (const [selected, cap, expected] of [
    ["c", bytes, "a"], ["b", bytes, "b"], ["a", bytes - 1, "b"],
  ] as const) {
    const h = setup();
    try {
      h.send({ ...h.parent, bundle: { ...h.parent.bundle, selected, maxBytes: cap } });
      await tick();
      const frame = h.frames[1]!.frame;
      expect(frame.deltas.map(d => d.path)).toEqual(expected === "a"
        ? [["a"], ["a", "comments", "public"]] : [["b"]]);
      expect(new TextEncoder().encode(stringifyDeltaFrame(frame)).length).toBeLessThanOrEqual(cap);
      expect(h.server.stats().subscribeCount).toBe(3);
    } finally { h.server.close(); }
  }
});

it("does not steal existing cuts or dispatch unregistered children", async () => {
  const h = setup();
  try {
    const { bundle, ...ordinary } = h.parent;
    h.send({ ...ordinary, cutId: child });
    h.send(h.parent);
    h.send({ ...h.parent, cutId: "third", bundle: { cutId: "bundle:other", detail: "list" } });
    await tick();
    expect(h.server.stats().subscribeCount).toBe(3);
    expect(h.server.inspect().activeCuts.every(c => c.view === list.name)).toBe(true);
  } finally { h.server.close(); }
});

it.each([1, 50])("limits a requested %i members by both server and client caps", async first => {
  const h = setup();
  try {
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, first } });
    await tick();
    const roots = h.frames[1]!.frame.deltas.filter(d => d.path.length === 1).map(d => d.path[0]);
    expect(roots.sort()).toEqual(first === 1 ? ["a"] : ["a", "b"]);
  } finally { h.server.close(); }
});

it("ignores malformed offers and enforces a lower caller byte cap without losing the parent", async () => {
  const h = setup();
  try {
    const offers = [null, false, [], { cutId: "parent" }, { cutId: "@ack" }, { first: "2" },
      { first: 0 }, { first: 1.5 }, { maxBytes: -1 }, { maxBytes: null }];
    for (const [i, offer] of offers.entries()) {
      h.send({ ...h.parent, cutId: "parent" + i,
        bundle: (offer && !Array.isArray(offer) ? { ...h.parent.bundle, ...offer } : offer) as typeof h.parent.bundle });
    }
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, maxBytes: 1 } });
    await tick();
    expect(h.frames).toHaveLength(offers.length + 1);
    expect(h.server.stats()).toMatchObject({ activeCuts: offers.length + 1, subscribeCount: offers.length + 2 });
    expect(h.server.inspect().scheduler?.inFlightBackgroundQueries).toBe(0);
  } finally { h.server.close(); }
});

it("releases both a queued child and its sibling's permit on disconnect during delivery", async () => {
  let queued = 0;
  const h = setup(undefined, { onFrame(id) {
    if (id === child && !queued) {
      queued = h.server.inspect().scheduler!.queuedBackgroundTasks;
      h.disconnect("reader");
    }
  } });
  try {
    h.send(h.parent);
    h.send({ ...h.parent, cutId: "second", bundle: { ...h.parent.bundle, cutId: "bundle:second" } });
    await tick();
    expect(queued).toBe(1);
    expect(h.server.stats().activeCuts).toBe(0);
    expect(h.server.inspect().scheduler).toMatchObject({ queuedBackgroundTasks: 0, inFlightBackgroundQueries: 0 });
    h.send(h.parent);
    await tick();
    expect(h.server.stats().activeCuts).toBe(2);
  } finally { h.server.close(); }
});

it("never starts a child when queue overflow discards its parent", async () => {
  const h = setup(undefined, { maxQueueSize: 1 });
  try {
    h.send(h.parent);
    h.send({ ...h.parent, cutId: "second", bundle: { ...h.parent.bundle, cutId: "bundle:other" } });
    await tick();
    expect(h.frames).toHaveLength(0);
    expect(h.server.stats()).toMatchObject({ activeCuts: 0, subscribeCount: 2 });
  } finally { h.server.close(); }
});

it.each(["parent", child])("does not leak a child when delivery of %s throws", async failed => {
  const h = setup(undefined, { onFrame(id) { if (id === failed) throw Error("closed"); } });
  try {
    h.send(h.parent);
    await tick();
    expect(h.server.stats()).toMatchObject({ activeCuts: 1, subscribeCount: failed === child ? 2 : 1 });
    expect(h.server.inspect().scheduler?.inFlightBackgroundQueries).toBe(0);
  } finally { h.server.close(); }
});
