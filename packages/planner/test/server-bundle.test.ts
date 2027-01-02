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
const projects = table<{ id: string }>("projects");
const project = view("project", {
  from: { projects }, params: { key: param.string() },
  query: (q, t, p) => q.from({ pr: t.projects }).where(({ pr }) => eq(pr.id, p.key))
    .select(({ pr }) => ({ id: pr.id })),
});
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
const siblings = view("siblings", {
  from: { issues }, params: { ownerId: param.string() },
  query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.project, p.ownerId))
    .select(({ i }) => header.select(q, i, t))
    .orderBy(({ i }) => i.created, "desc").orderBy(({ i }) => i.id, "asc"),
});
const preview = view("preview", {
  from: { issues }, params: { scope: param.string(), key: param.string() }, wireProjection: "minimal",
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.project, p.scope), eq(i.id, p.key)))
    .select(({ i }) => ({ id: i.id, project: i.project })),
});
const overflowPreview = { cutId: "bundle:preview", view: preview.name, maxBytes: 768 };
const previewOptions = { previewBytes: 768, sameWatermark: true };
const child = "bundle:group";
const page = "bundle:page";
const index = { cutId: "bundle:index", view: siblings.name, maxBytes: 4096, maxRows: 10 };
const indexBudget = { maxBytes: 4096, maxRows: 10 };
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function setup(maxBytes?: number, options: {
  maxQueueSize?: number; onFrame?: (id: string) => void; sameWatermark?: boolean; index?: typeof indexBudget;
  onSubscribe?: (id: string, params: Readonly<Record<string, readonly unknown[]>>) => void;
  previewBytes?: number; deny?: (key: unknown) => boolean;
} = {}) {
  const bundle = defineBundle({ parent: project, list, detail, first: 2, maxBytes,
    ...(options.index && { index: { view: siblings, ...options.index } }),
    ...(options.previewBytes && { overflowPreview: { view: preview, maxBytes: options.previewBytes } }),
    ...(options.sameWatermark && { sameWatermark: true }),
  });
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
    views: [project, list, detail, siblings, preview], tables: [projects, issues, comments], transport, bundles: [bundle],
    scheduler: { maxBackgroundQueries: 2, maxBackgroundQueriesPerClient: 1 },
    onEvent(event) { if (event.type === "cut:subscribe") options.onSubscribe?.(event.cutId, event.params); },
    ...(options.maxQueueSize !== undefined && { maxQueueSize: options.maxQueueSize }),
    scope: ({ session }) => row => session === "admin" || (row.id !== "secret" && !options.deny?.(row.id)),
    initialData: {
      projects: [{ id: "p" }, { id: "secret" }],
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
  const chain = { type: "subscribe", view: project.name, cutId: "root",
    params: { [bundle.parentId!.key]: ["p"] },
    bundle: { ...parent.bundle, page: { cutId: page, view: list.name } } } as const;
  return { server, frames, parent, chain, send, disconnect, switchOwner() { owner = "admin"; } };
}

it.each(["parent", "chain"] as const)("only previews the skipped authorized root from %s", async source => {
  const h = setup(3000, previewOptions);
  try {
    h.server.insert(comments, { id: "雪".repeat(1800), parent: "a" });
    const root = h[source];
    h.send({ ...root, bundle: { ...root.bundle, overflowPreview } });
    await tick();
    const parts = h.frames.map(f => f.frame);
    expect(parts.slice(-2).map(f => f.cutId)).toEqual([child, overflowPreview.cutId]);
    expect(parts.at(-2)!.deltas.map(d => d.path)).toEqual([["b"]]);
    expect(parts.at(-1)!.deltas.map(d => d.path)).toEqual([["a"]]);
    expect(parts.every(f => f.watermark === parts[0]!.watermark)).toBe(true);
    const bytes = parts.slice(1).map(f => new TextEncoder().encode(stringifyDeltaFrame(f)).length);
    expect(bytes.at(-1)).toBeLessThanOrEqual(overflowPreview.maxBytes);
    expect(bytes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3000);
    h.server.delete(issues, "a");
    await tick();
    expect(h.frames.filter(f => f.frame.cutId === overflowPreview.cutId).at(-1)!.frame.deltas[0]!.weight).toBe(-1);
    h.disconnect("reader");
    expect(h.server.stats().activeCuts).toBe(0);
  } finally { h.server.close(); }
});

it("uses the full detail budget before reserving preview bytes", async () => {
  const h = setup(2400, { sameWatermark: true, previewBytes: 2399 });
  try {
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, overflowPreview: { ...overflowPreview, maxBytes: 2399 } } });
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent", child]);
    expect(h.frames[1]!.frame.deltas).toHaveLength(3);
    expect(h.server.stats().subscribeCount).toBe(2);
  } finally { h.server.close(); }
});

it("can preview even a single thread when no full member fits", async () => {
  const h = setup(1800, previewOptions);
  try {
    h.server.insert(comments, { id: "雪".repeat(1600), parent: "a" });
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, first: 1, overflowPreview } });
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent", overflowPreview.cutId]);
    expect(h.frames[1]!.frame.deltas.map(d => d.path)).toEqual([["a"]]);
    expect(h.server.stats().activeCuts).toBe(2);
  } finally { h.server.close(); }
});

it("excludes denied members before preview admission and rechecks preview visibility independently", async () => {
  const denied = new Set<unknown>();
  const requested: unknown[] = [];
  const h = setup(2000, { ...previewOptions,
    deny: key => denied.has(key),
    onFrame(id) { if (id === "parent") denied.add("b"); },
    onSubscribe(id, params) {
      if (id === overflowPreview.cutId) {
        requested.push(...Object.values(params).flat());
        denied.add("a");
      }
    },
  });
  try {
    h.server.insert(comments, { id: "雪".repeat(1600), parent: "a" });
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, overflowPreview } });
    await tick();
    expect(requested.sort()).toEqual(["a", "p"]);
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent"]);
    expect(h.server.stats().activeCuts).toBe(1);
  } finally { h.server.close(); }
});

it.each(["replacement", "cancel", "watermark", "bytes"])("discards a preview after %s", async reason => {
  let detailStarts = 0;
  const h = setup(2200, { ...previewOptions,
    onSubscribe(id) {
      if (id !== child || ++detailStarts !== 2) return;
      if (reason === "cancel") h.send({ type: "unsubscribe", cutId: overflowPreview.cutId });
      if (reason === "replacement") h.send({ type: "subscribe", view: list.name,
        cutId: overflowPreview.cutId, params: h.parent.params });
    },
    onFrame(id) {
      if (reason === "watermark" && id === child) h.server.insert(projects, { id: "change" });
    },
  });
  try {
    h.server.insert(comments, { id: "雪".repeat(1600), parent: "a" });
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, overflowPreview:
      reason === "bytes" ? { ...overflowPreview, maxBytes: 1 } : overflowPreview } });
    await tick();
    expect(detailStarts).toBe(2);
    const active = h.server.inspect().activeCuts;
    expect(active.filter(c => c.cutId === overflowPreview.cutId).map(c => c.view))
      .toEqual(reason === "replacement" ? [list.name] : []);
    expect(active.some(c => c.cutId === child)).toBe(true);
    expect(h.server.inspect().scheduler?.inFlightBackgroundQueries).toBe(0);
  } finally { h.server.close(); }
});

it.each(["parent", "chain"] as const)("dispatches scoped details before the live index from %s", async source => {
  const h = setup(undefined, { index: indexBudget });
  try {
    h.server.insert(issues, { id: "d", project: "p", created: -1 });
    const root = h[source];
    h.send({ ...root, bundle: { ...root.bundle, index, sameWatermark: true } });
    h.switchOwner();
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(
      source === "parent" ? ["parent", child, index.cutId] : ["root", page, child, index.cutId],
    );
    expect(h.frames.every(f => f.owner === "reader")).toBe(true);
    expect(h.frames.at(-1)!.frame.deltas.map(d => d.path[0]).sort()).toEqual(["a", "b", "c", "d"]);
    h.server.insert(issues, { id: "e", project: "p", created: -2 });
    await tick();
    expect(h.frames.at(-1)!.frame.cutId).toBe(index.cutId);
    expect(h.frames.at(-1)!.frame.deltas.map(d => d.path)).toEqual([["e"]]);
  } finally { h.server.close(); }
});

it.each([index.cutId, child])("cancels %s before the parent arrives while retaining its sibling", async id => {
  const h = setup(undefined, { index: indexBudget });
  try {
    h.send({ ...h.chain, bundle: { ...h.chain.bundle, index } });
    h.send({ type: "unsubscribe", cutId: id });
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["root", page, id === child ? index.cutId : child]);
    expect(h.server.stats().activeCuts).toBe(3);
  } finally { h.server.close(); }
});

it.each([false, true])("honors synchronous index cancellation during detail admission (replace=%s)", async replace => {
  const h = setup(undefined, { index: indexBudget, onSubscribe(id) {
    if (id !== child) return;
    h.send({ type: "unsubscribe", cutId: index.cutId });
    if (replace) h.send({ type: "subscribe", cutId: index.cutId, view: list.name, params: h.parent.params });
  } });
  try {
    h.send({ ...h.chain, bundle: { ...h.chain.bundle, index } });
    await tick();
    const reused = h.server.inspect().activeCuts.filter(c => c.cutId === index.cutId);
    expect(reused.map(c => c.view)).toEqual(replace ? [list.name] : []);
    expect(h.server.stats().subscribeCount).toBe(replace ? 4 : 3);
    expect(h.frames.some(f => f.frame.cutId === child)).toBe(true);
  } finally { h.server.close(); }
});

it.each([
  [2, 10, 4096, 4096], [10, 2, 4096, 4096], [10, 10, 1, 4096], [10, 10, 4096, 1],
])("drops the entire index at row limits %i/%i and byte limits %i/%i", async (rows, maxRows, bytes, maxBytes) => {
  const h = setup(undefined, { index: { maxBytes: bytes, maxRows: rows } });
  try {
    h.send({ ...h.parent, bundle: { ...h.parent.bundle, index: { ...index, maxRows, maxBytes } } });
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent", child]);
    expect(h.server.stats()).toMatchObject({ activeCuts: 2, subscribeCount: 3 });
    expect(h.server.inspect().scheduler?.inFlightBackgroundQueries).toBe(0);
  } finally { h.server.close(); }
});

it("reserves index bytes before packing detail and charges nothing when the index is omitted", async () => {
  for (const offer of [true, false]) {
    const h = setup(index.maxBytes + 1, { index: indexBudget });
    try {
      h.send({ ...h.parent, bundle: { ...h.parent.bundle, ...(offer && { index }) } });
      await tick();
      expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent", offer ? index.cutId : child]);
    } finally { h.server.close(); }
  }
});

it.each(["root", page, child])("rejects late branches when the watermark changes after %s", async after => {
  const h = setup(undefined, { index: indexBudget, sameWatermark: after === page,
    onFrame(id) {
      if (id === after) h.server.insert(projects, { id: "revision-change" });
    },
  });
  try {
    h.send({ ...h.chain, bundle: { ...h.chain.bundle, index, sameWatermark: after !== page } });
    await tick();
    const expected = ["root", page, child];
    expect(h.frames.map(f => f.frame.cutId)).toEqual(expected.slice(0, expected.indexOf(after) + 1));
    expect(h.server.stats().activeCuts).toBe(h.frames.length);
    expect(h.server.inspect().scheduler).toMatchObject({ inFlightBackgroundQueries: 0, queuedBackgroundTasks: 0 });
  } finally { h.server.close(); }
});

it("requires a nonempty authorized list before requesting an index", async () => {
  const h = setup(undefined, { index: indexBudget });
  try {
    h.send({ ...h.parent, params: { [list.plan.params[0]!.key]: ["missing"] },
      bundle: { ...h.parent.bundle, index } });
    await tick();
    expect(h.server.stats()).toMatchObject({ activeCuts: 1, subscribeCount: 1 });
  } finally { h.server.close(); }
});

it("hands off a scoped paginated page and live group only after an authorized parent", async () => {
  const h = setup();
  try {
    h.server.insert(issues, { id: "d", project: "p", created: 0 });
    h.send(h.chain);
    h.switchOwner();
    await tick();
    expect(h.frames.map(f => [f.owner, f.frame.cutId])).toEqual([
      ["reader", "root"], ["reader", page], ["reader", child],
    ]);
    expect(h.frames[1]!.frame.hasMore).toBe(true);
    expect(h.frames[2]!.frame.deltas.map(d => d.path)).toEqual(expect.arrayContaining([
      ["a"], ["b"], ["a", "comments", "public"],
    ]));
    expect(h.frames[2]!.frame.deltas).toHaveLength(3);
    h.server.insert(comments, { id: "new", parent: "b" });
    h.server.insert(issues, { id: "latest", project: "p", created: 10 });
    await tick();
    expect(h.frames.slice(3).filter(f => f.frame.cutId === page).flatMap(f => f.frame.deltas.map(d => d.path)))
      .toContainEqual(["latest"]);
    expect(h.frames.slice(3).filter(f => f.frame.cutId === child).flatMap(f => f.frame.deltas.map(d => d.path)))
      .toEqual([["b", "comments", "new"]]);
    h.disconnect("reader");
    expect(h.server.stats().activeCuts).toBe(0);
  } finally { h.server.close(); }
});

it("refuses a denied, missing or ambiguous parent even when its issues are readable", async () => {
  const h = setup();
  try {
    h.server.insert(issues, { id: "orphan", project: "secret", created: 10 });
    for (const [index, values] of [["secret"], ["absent"], ["p", "secret"]].entries()) {
      h.send({ ...h.chain, cutId: "project" + index, params: { [project.plan.params[0]!.key]: values } });
      await tick();
    }
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["project0", "project1", "project2"]);
    expect(h.server.stats().subscribeCount).toBe(3);
  } finally { h.server.close(); }
});

it.each([["root", 0], [page, 1], [child, 2]] as const)(
  "cancels %s and only its outstanding descendants before handoff", async (cutId, count) => {
    const h = setup();
    try {
      h.send(h.chain);
      h.send({ type: "unsubscribe", cutId });
      await tick();
      expect(h.frames.map(f => f.frame.cutId)).toEqual(["root", page].slice(0, count));
      expect(h.server.stats().activeCuts).toBe(count);
    } finally { h.server.close(); }
  },
);

it("enforces the combined initial page and detail byte cap at exact boundaries", async () => {
  const reference = setup();
  const size = (frame: DeltaFrame) => new TextEncoder().encode(stringifyDeltaFrame(frame)).byteLength;
  let pageSize: number, total: number;
  try {
    reference.send(reference.chain);
    await tick();
    pageSize = size(reference.frames[1]!.frame);
    total = pageSize + size(reference.frames[2]!.frame);
  } finally { reference.server.close(); }
  for (const [limit, count] of [[pageSize - 1, 1], [pageSize, 2], [total, 3]] as const) {
    const h = setup(limit);
    try {
      h.send(h.chain);
      await tick();
      expect(h.server.stats().activeCuts).toBe(count);
      expect(h.frames).toHaveLength(count);
      expect(h.frames.slice(1).reduce((n, f) => n + size(f.frame), 0)).toBeLessThanOrEqual(limit);
    } finally { h.server.close(); }
  }
});

it("keeps the adopted page when a detail is cancelled during its delivery", async () => {
  const h = setup(undefined, { onFrame(id) {
    if (id === page) h.send({ type: "unsubscribe", cutId: child });
  } });
  try {
    h.send(h.chain);
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["root", page]);
    h.send({ type: "unsubscribe", cutId: "root" });
    expect(h.server.stats().activeCuts).toBe(1);
    h.send({ type: "unsubscribe", cutId: page });
    expect(h.server.stats().activeCuts).toBe(0);
  } finally { h.server.close(); }
});

it("preserves a newly occupied detail ID when the original parent is cancelled", async () => {
  const h = setup();
  try {
    h.send(h.chain);
    h.send({ type: "unsubscribe", cutId: child });
    h.send(h.parent);
    h.send({ type: "unsubscribe", cutId: "root" });
    await tick();
    expect(h.frames.map(f => f.frame.cutId)).toEqual(["parent", child]);
    expect(h.server.stats().activeCuts).toBe(2);
  } finally { h.server.close(); }
});

it("rejects unregistered, recursive, conflicting or already occupied page slots", async () => {
  const h = setup();
  try {
    const { bundle, ...ordinary } = h.parent;
    h.send({ ...ordinary, cutId: page });
    for (const [i, override] of [
      { cutId: "root" }, { cutId: child }, { view: detail.name }, { view: project.name },
      { bundle: h.chain.bundle }, {},
    ].entries()) {
      h.send({ ...h.chain, bundle: { ...h.chain.bundle, page: {
        ...h.chain.bundle.page, cutId: i === 5 ? page : "bundle:p" + i, ...override,
      } } });
      await tick();
    }
    expect(h.server.stats().subscribeCount).toBe(7);
    expect(h.server.stats().activeCuts).toBe(2);
  } finally { h.server.close(); }
});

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
