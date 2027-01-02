// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { AsyncResult, clock, parseDeltaFrame, stringifyDeltaFrame, type Delta, type DeltaFrame } from "@doeixd/uivm-core";
import { canonicalParams } from "../src/canonical-params.js";
import { checkpoint, RESUME_MARKER } from "../src/pipeline/route-resume.js";
import { createRouteResumeClient, type RouteResumeClientOptions } from "../src/pipeline/route-resume-client.js";
import { createRouteResumeServer } from "../src/pipeline/route-resume-server.js";
import { memoryRouteStorage, type RouteStorage } from "../src/route-storage.js";
import type { ClientMessage, ServerMessage } from "../src/transport.js";
import { payloads } from "../src/warming-signals.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

type Subscribe = Extract<ClientMessage, { type: "subscribe" }>;
const request: Subscribe = { type: "subscribe", cutId: "list", view: "issues", params: { z: [42], a: ["p"] } };
const rows = ["c", "a", "b"].map(key => ({ key, value: { id: key, title: "cached " + key }, table: "issues" }));
const digest = checkpoint(rows).digest;
const paramsKey = canonicalParams(request.params);
const route = JSON.stringify([request.view, paramsKey]);
function seed() {
  const savedAt = Date.now();
  return { type: "replace" as const, route, puts: rows, deletes: [],
    record: { view: request.view, paramsKey, savedAt, expiresAt: savedAt + 60_000,
      tables: ["issues"], hasMore: false } };
}
const delta = (key: string): Delta => ({ path: [key], weight: 1, clock: clock(42n),
  value: AsyncResult.success({ id: key, title: "live " + key }) });
const marker = (indices: unknown, token = digest): Delta => ({
  path: [RESUME_MARKER, token], weight: 1, clock: clock(42n), value: AsyncResult.success(indices),
});
const frame = (...deltas: Delta[]): DeltaFrame => ({ cutId: request.cutId, watermark: 42n, deltas });

function setup(overrides: Partial<RouteResumeClientOptions> = {}, adapter: RouteStorage = memoryRouteStorage()) {
  const onResume = vi.fn();
  const resume = createRouteResumeClient({ views: [request.view], onResume, ...overrides });
  const store = resume.storage(adapter);
  const sent: Subscribe[] = [];
  const controls: string[] = [];
  const received: DeltaFrame[] = [];
  let inbound!: (msg: ServerMessage) => void;
  const reset = vi.fn();
  const wrapped = resume.wrap({
    send(msg) {
      controls.push(msg.type + ("cutId" in msg ? ":" + msg.cutId : ""));
      if (msg.type === "subscribe") sent.push(msg);
    },
    onMessage(fn) { inbound = fn; return () => {}; },
    resetSession: reset,
  });
  wrapped.onMessage(msg => received.push(msg.frame));
  return {
    resume, wrapped, reset, store, sent, controls, received, onResume,
    reply: (data: DeltaFrame) => inbound({ type: "frame", frame: data }),
    subscribe(overrides: Partial<Subscribe> = {}) {
      wrapped.send({ ...request, ...overrides });
      return sent.at(-1)?.routeResume;
    },
    async restore(entry = seed()) {
      await store.apply("alice", [entry]);
      return store.read("alice");
    },
  };
}

it("offers synchronously without waiting for disk and only matches the exact typed request", async () => {
  const h = setup();
  const restoring = h.restore();
  expect(h.subscribe()).toBe("");
  await restoring;
  expect(h.sent).toHaveLength(1);
  expect(h.subscribe({ params: { a: ["p"], z: [42] } })).toBe(digest);
  expect(h.subscribe({ params: { z: ["42"], a: ["p"] } })).toBe("");
  const bundle = { cutId: "bundle:next", detail: "detail" };
  expect(h.subscribe({ bundle, paramEpoch: 0 })).toBe(digest);
  expect(h.sent.at(-1)?.bundle).toEqual(bundle);
  for (const excluded of [
    { view: "private" }, { paramEpoch: 1 }, { planFingerprint: "compiled" },
    { window: { requestId: 1, limit: 2 } }, { projectionReuse: {} },
  ]) expect(h.subscribe(excluded)).toBeUndefined();
});

it("rebuilds current order from the pinned copy, dropping omitted rows and preserving measured bytes", async () => {
  const h = setup();
  const restored = await h.restore();
  restored[0]!.rows[0]!.value.title = "mutated after read";
  expect(h.subscribe()).toBe(digest);
  await h.store.apply("alice", [{ ...seed(), type: "patch", puts: [rows[1]!] }]);
  expect(h.subscribe({ cutId: "next" })).toBe("");
  const wire = { ...frame(marker([2, -1, 0]), delta("d")), hasMore: true, capabilities: ["v1"] };
  payloads.set(wire, 111);
  h.reply(wire);
  expect(h.received[0]).toMatchObject({ cutId: "list", watermark: 42n, hasMore: true, capabilities: ["v1"] });
  const data = h.received[0]!.deltas;
  expect(data.map(d => d.path)).toEqual([["c"], ["d"], ["a"]]);
  expect(data.map(d => AsyncResult.isSuccess(d.value) && d.value.value))
    .toEqual([rows[0]!.value, { id: "d", title: "live d" }, rows[1]!.value]);
  expect(data.every(d => d.clock.serverLsn === 42n && d.clock.clientSeq === 0 && d.weight === 1)).toBe(true);
  expect(payloads.get(h.received[0]!)).toBe(111);
  expect(h.onResume).toHaveBeenCalledWith("issues", 2, 1);
  h.reply(frame(delta("more")));
  expect(h.received.at(-1)?.deltas[0]?.path).toEqual(["more"]);
});

it("isolates reused row objects between concurrent offers and tolerates a throwing observer", async () => {
  const h = setup({ onResume: () => { throw Error("observer"); } });
  await h.restore();
  h.subscribe();
  h.subscribe({ cutId: "other" });
  h.reply(frame(marker([0])));
  const first = h.received[0]!.deltas[0]!.value;
  if (!AsyncResult.isSuccess(first)) throw Error("missing row");
  (first.value as Record<string, unknown>).title = "edited";
  h.reply({ ...frame(marker([0])), cutId: "other" });
  expect(h.received[1]?.deltas[0]?.value).toMatchObject({ value: { title: "cached a" } });
});

it("passes ordinary misses through untouched even when a real row or parent key equals the marker", async () => {
  const h = setup();
  await h.restore();
  h.subscribe();
  const full = frame(delta(RESUME_MARKER), { ...delta("c"), path: [RESUME_MARKER, "comments", "c"] });
  h.reply(full);
  h.reply(frame(full.deltas[1]!));
  expect(h.received[0]).toBe(full);
  expect(h.received[1]?.deltas).toEqual([full.deltas[1]]);
  expect(h.onResume).not.toHaveBeenCalled();
});

it("reconciles a real encoded server complement and retains the ordinary clock and page metadata", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const h = setup();
  const server = createRouteResumeServer({ views: [request.view] });
  const base = rows.map(({ key, value }) => ({ ...delta(key),
    value: AsyncResult.success({ ...value, title: "large".repeat(200) }) }));
  server.compress(request.view, paramsKey, h.subscribe()!, frame(...base));
  await h.restore({ ...seed(), puts: rows.map(row =>
    ({ ...row, value: { ...row.value, title: "large".repeat(200) } })) });
  const next = { ...frame(base[2]!, delta("new"), base[0]!), hasMore: true };
  const wire = server.compress(request.view, paramsKey, h.subscribe()!, next);
  expect(wire.deltas[0]!.path[0]).toBe(RESUME_MARKER);
  h.reply(parseDeltaFrame(stringifyDeltaFrame(wire)));
  expect(stringifyDeltaFrame(h.received[0]!)).toEqual(stringifyDeltaFrame(next));
});

function restoring() {
  vi.useFakeTimers();
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  const gate = { promise, resolve, reject };
  const store = memoryRouteStorage();
  const h = setup({ waitForRestoreMs: 180 }, {
    ...store,
    async read() {
      await gate.promise;
      const { record, puts } = seed();
      return [{ record, rows: puts }];
    },
  });
  const read = h.store.read("alice");
  return { ...h, read, gate };
}

it("waits for an active restore only on eligible reads and sends the digest as soon as it arrives", async () => {
  const h = restoring();
  h.subscribe();
  h.subscribe({ cutId: "other", view: "other" });
  h.subscribe({ cutId: "window", window: { requestId: 1, limit: 5 } });
  vi.advanceTimersByTime(179);
  expect(h.controls).toEqual(["subscribe:other", "subscribe:window"]);
  h.gate.resolve();
  await h.read;
  expect(h.sent.at(-1)).toMatchObject({ cutId: "list", routeResume: digest });
  expect(vi.getTimerCount()).toBe(0);
  expect(h.subscribe({ cutId: "next" })).toBe(digest);
  expect(h.sent).toHaveLength(4);
});

it("sends a cold request exactly once on timeout, and a late restore only benefits the next request", async () => {
  const h = restoring();
  h.subscribe();
  vi.advanceTimersByTime(180);
  expect(h.sent).toEqual([{ ...request, routeResume: "" }]);
  h.gate.resolve();
  await h.read;
  expect(h.sent).toHaveLength(1);
  expect(h.subscribe({ cutId: "next" })).toBe(digest);
});

it("falls back immediately after a failed restore and propagates the storage error", async () => {
  const h = restoring();
  h.subscribe();
  h.gate.reject(new Error("blocked"));
  await expect(h.read).rejects.toThrow("blocked");
  expect(h.sent).toEqual([{ ...request, routeResume: "" }]);
  expect(vi.getTimerCount()).toBe(0);
});

it("orders subsequent controls after the corresponding subscription without releasing other reads", async () => {
  const h = restoring();
  h.subscribe({ bundle: { cutId: "bundle:child", detail: "detail" } });
  h.subscribe({ cutId: "second" });
  h.subscribe({ cutId: "third" });
  h.wrapped.send({ type: "unsubscribe", cutId: "bundle:child" });
  h.wrapped.send({ type: "updateParams", cutId: "second", params: { z: [4] }, paramEpoch: 1 });
  expect(h.controls).toEqual(["subscribe:list", "unsubscribe:bundle:child", "subscribe:second", "updateParams:second"]);
  h.gate.resolve();
  await h.read;
  expect(h.sent.map(msg => msg.routeResume)).toEqual(["", "", digest]);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["reset", "close"])("discards held offers and timers on %s", async op => {
  const h = restoring();
  h.subscribe();
  if (op === "reset") h.wrapped.resetSession();
  else h.wrapped.close();
  expect(vi.getTimerCount()).toBe(0);
  h.gate.resolve();
  await h.read;
  vi.advanceTimersByTime(200);
  expect(h.sent).toHaveLength(0);
  if (op === "reset") expect(h.subscribe()).toBe("");
});

it("sends immediately when there is no pending restore", () => {
  const h = setup({ waitForRestoreMs: 180 });
  expect(h.subscribe()).toBe("");
});

it.each([
  frame(marker([3])), frame(marker([-2])), frame(marker([0.5])), frame(marker([0, 0])),
  frame(marker([0, -1]), delta("a")), frame(marker([-1])), frame(marker([1]), delta("d")),
  frame(marker([0], "wrong")), frame(marker("invalid")), frame(delta("d"), marker([0])),
  frame(marker([])), frame(marker([-1]), delta("new")),
  frame({ ...marker([0]), clock: clock(1n) }), frame(marker([-1]), { ...delta("a"), weight: -1 }),
  { ...frame(marker([0])), paramEpoch: 1 },
])("rejects malformed complement %# before it reaches a mirror", async invalid => {
  const h = setup();
  await h.restore();
  h.subscribe();
  h.reply(invalid);
  expect(h.received).toEqual([{ cutId: "@resync", watermark: 42n, deltas: [] }]);
  expect(h.onResume).not.toHaveBeenCalled();
  expect(h.subscribe()).toBe("");
});

it.each(["unsubscribe", "reset", "close", "other scope"])("releases an outstanding offer on %s", async op => {
  const h = setup();
  await h.restore();
  h.subscribe();
  if (op === "unsubscribe") h.wrapped.send({ type: "unsubscribe", cutId: "list" });
  if (op === "reset") { h.wrapped.resetSession(); expect(h.reset).toHaveBeenCalledOnce(); }
  if (op === "close") h.wrapped.close();
  if (op === "other scope") await h.store.read("bob");
  h.reply(frame(marker([0])));
  expect(h.received).toEqual([]);
  if (op !== "close") expect(h.subscribe()).toBe(op === "unsubscribe" ? digest : "");
});

it("flushes held requests cold on storage clear and ignores the stale disk read", async () => {
  const h = restoring();
  h.subscribe();
  await h.store.clear("alice");
  expect(h.sent).toEqual([{ ...request, routeResume: "" }]);
  expect(vi.getTimerCount()).toBe(0);
  h.gate.resolve();
  await h.read;
  expect(h.subscribe({ cutId: "other" })).toBe("");
  expect(h.sent).toHaveLength(2);
});

it("accepts a full response after storage clear but requests resync for a complement", async () => {
  const h = setup();
  await h.restore();
  h.subscribe();
  h.subscribe({ cutId: "other" });
  await h.store.clear("alice");
  const full = frame(delta("normal"));
  h.reply(full);
  h.reply({ ...frame(marker([0])), cutId: "other" });
  expect(h.received).toEqual([full, { cutId: "@resync", watermark: 42n, deltas: [] }]);
  expect(h.onResume).not.toHaveBeenCalled();
});

it("does not offer unsupported, expired, or over-budget data", async () => {
  for (const options of [{ maxRows: 2 }, { maxBytes: 10 }]) {
    const h = setup(options);
    await h.restore();
    expect(h.subscribe()).toBe("");
  }
  const h = setup();
  const entry = seed();
  await h.restore({ ...entry, record: { ...entry.record, tables: ["issues", "users"] } });
  expect(h.subscribe()).toBe("");
  await h.restore(entry);
  expect(h.subscribe()).toBe(digest);
  vi.spyOn(Date, "now").mockReturnValue(entry.record.expiresAt);
  expect(h.subscribe()).toBe("");
});

it("prevents late reads from reinstalling a prior session's rows", async () => {
  const h = setup();
  await h.store.apply("alice", [seed()]);
  const restoring = h.store.read("alice");
  h.resume.clear();
  await restoring;
  expect(h.subscribe()).toBe("");
});

it("counts pinned checkpoints against the shared budget until a cut releases its offer", async () => {
  const h = setup({ maxRows: rows.length });
  await h.restore();
  expect(h.subscribe()).toBe(digest);
  const params = { z: [99] };
  const record = { ...seed().record, paramsKey: canonicalParams(params) };
  await h.store.apply("alice", [{ type: "drop", route },
    { ...seed(), route: JSON.stringify([record.view, record.paramsKey]), record }]);
  await h.store.read("alice");
  expect(h.subscribe({ cutId: "other", params })).toBe("");
  h.wrapped.send({ type: "unsubscribe", cutId: "list" });
  await h.store.read("alice");
  expect(h.subscribe({ cutId: "other", params })).toBe(digest);
});
