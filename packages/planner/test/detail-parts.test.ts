// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { fragment, includeFragment } from "../src/fragment.js";
import { mountDetailParts } from "../src/pipeline/detail-parts.js";
import { and, eq, param, table } from "../src/query.js";
import { createMemoryHarness } from "../src/testing.js";
import { createPostFailureFrame } from "../src/transport-internal.js";
import { view } from "../src/view-builder.js";

type Issue = { id: string; projectId: string; title: string };
const issues = table<Issue>("issues");
const notes = table<{ id: string; issueId: string; text: string }>("notes");
const route = { projectId: "p", issueId: "a" };
const params = { projectId: param.string(), issueId: param.string() };
const body = view("body", {
  from: { issues }, params, wireProjection: "minimal",
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => and(eq(i.projectId, p.projectId), eq(i.id, p.issueId)))
    .select(({ i }) => ({ id: i.id, projectId: i.projectId, title: i.title })),
});
const thread = fragment(issues, {
  id: true, projectId: true,
  comments: includeFragment(fragment(notes, { id: true, issueId: true, text: true }), {
    on: (issue, note) => eq(issue.id, note.issueId), orderBy: note => note.id,
  }),
});
const discussion = view("discussion", {
  from: { issues, notes }, params, wireProjection: "minimal",
  // Matching semantics do not depend on source alias or equality order.
  query: (q, t, p) => q.from({ issue: t.issues })
    .where(({ issue }) => and(eq(issue.id, p.issueId), eq(issue.projectId, p.projectId)))
    .select(({ issue }) => thread.select(q, issue, t)),
});
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanups.splice(0)) await dispose();
});

function setup() {
  const h = createMemoryHarness({
    tables: [issues, notes], views: [body, discussion],
    initialData: {
      issues: [{ id: "a", projectId: "p", title: "A" }],
      notes: [{ id: "n", issueId: "a", text: "A comment" }],
    },
  });
  cleanups.push(() => h.dispose());
  const send = vi.spyOn(h.transport.client, "send");
  const released = async () => {
    await h.flush();
    expect(h.client.activeCuts()).toBe(0);
    expect(h.server.stats().activeCuts).toBe(0);
    expect(h.client.inspect().listDetails?.resolvers).toHaveLength(0);
  };
  return { ...h, send, released };
}

describe("mountDetailParts", () => {
  it("mounts matching parts together and releases both targets and resolvers exactly once", async () => {
    const { client, send, flush, released } = setup();
    const group = mountDetailParts(client, { body, discussion }, () => route);
    expect(group.matches()).toBe(true);
    expect(send.mock.calls.filter(([m]) => m.type === "subscribe")).toHaveLength(2);
    await flush();
    expect(group.parts.body.read.value()?.title).toBe("A");
    expect(group.parts.discussion.read.value()?.comments.keys()).toEqual(["n"]);
    expect(group.parts.body.target.cutId).not.toBe(group.parts.discussion.target.cutId);
    group.dispose();
    group.dispose();
    expect(group.matches()).toBe(false);
    expect(group.parts.body.read.value()).toBeUndefined();
    expect(group.parts.discussion.read.retry()).toBe(false);
    expect(send.mock.calls.filter(([m]) => m.type === "unsubscribe")).toHaveLength(2);
    await released();
  });

  it("validates all view identities and bindings before mounting the first part", async () => {
    const { client, send, released } = setup();
    const mount = vi.spyOn(client, "mount");
    const renamed = view("renamed", {
      from: { issues }, params: { projectId: param.string(), key: param.string() },
      query: (q, t, p) => q.from({ i: t.issues })
        .where(({ i }) => and(eq(i.id, p.key), eq(i.projectId, p.projectId)))
        .select(({ i }) => ({ id: i.id, projectId: i.projectId })),
    });
    const list = view("list", {
      from: { issues }, params: { projectId: param.string() },
      query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.projectId))
        .select(({ i }) => ({ id: i.id, projectId: i.projectId })),
    });
    const wrong = (source: typeof issues, swap = false) => view("wrong", {
      from: { source }, params,
      query: (q, t, p) => q.from({ i: t.source })
        .where(({ i }) => and(eq(i.id, swap ? p.projectId : p.issueId), eq(i.projectId, swap ? p.issueId : p.projectId)))
        .select(({ i }) => ({ id: i.id, projectId: i.projectId })),
    });
    expect(() => mountDetailParts(client, {}, () => route)).toThrow();
    for (const candidate of [
      { ...discussion, name: body.name }, renamed, list,
      wrong(issues, true), wrong(table<Issue>("issues")), wrong(table<Issue>("other")),
    ]) {
      expect(() => mountDetailParts(client, { body, discussion: candidate }, () => route)).toThrow();
    }
    expect(mount).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await released();
  });

  it("never falls back to default params or opens a multikey read for an invalid route", async () => {
    const { client, send, released } = setup();
    const mount = vi.spyOn(client, "mount");
    for (const invalid of [
      {}, { projectId: "p" }, { issueId: "a" }, { ...route, extra: "ignored" },
      ...[undefined, null, Infinity, NaN, true, {}, ["a"], ["a", "b"]].map(issueId => ({ ...route, issueId })),
    ]) {
      expect(() => mountDetailParts(client, { body, discussion }, () => invalid as typeof route)).toThrow();
    }
    expect(mount).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await released();
  });

  it("rolls back an already mounted part when the next mount throws", async () => {
    const { client, released } = setup();
    const original = client.mount.bind(client);
    const mount = vi.spyOn(client, "mount")
      .mockImplementationOnce((...args) => original(...args))
      .mockImplementationOnce(() => { throw Error("second mount"); });
    expect(() => mountDetailParts(client, { body, discussion }, () => route)).toThrow("second mount");
    expect(mount).toHaveBeenCalledTimes(2);
    await released();
  });

  it("releases even the target whose resolver failed to initialize", async () => {
    const { client, released } = setup();
    vi.spyOn(client, "resolveViewDetail").mockImplementationOnce(() => { throw Error("resolver"); });
    expect(() => mountDetailParts(client, { body, discussion }, () => route)).toThrow("resolver");
    await released();
  });

  it("keeps late confirmations hidden when the route changes before the first frame", async () => {
    const { client, flush, released } = setup();
    const current = { ...route };
    const group = mountDetailParts(client, { body, discussion }, () => current);
    current.issueId = "b";
    await flush();
    expect(group.matches()).toBe(false);
    expect(group.parts.body.target.first()?.title).toBe("A");
    expect(group.parts.discussion.target.first()?.comments.keys()).toEqual(["n"]);
    expect(group.parts.body.read.field("title")).toEqual({ available: false });
    expect(group.parts.discussion.read.field("comments")).toEqual({ available: false });
    group.dispose();
    await released();
  });

  it.each(["issueId", "projectId"] as const)("detaches reads and retries after a change to %s", async field => {
    const { client, transport, flush, released } = setup();
    const original = transport.client.send.bind(transport.client);
    const subscriptions: string[] = [];
    transport.client.send = msg => {
      if (msg.type === "subscribe") {
        subscriptions.push(msg.view);
        if (msg.view === discussion.name) {
          transport.server.send(createPostFailureFrame(msg, Error("lost"), 0n)!);
          return;
        }
      }
      original(msg);
    };
    let current = route;
    const group = mountDetailParts(client, { body, discussion }, () => current);
    await flush();
    expect(group.parts.body.read.value()?.title).toBe("A");
    expect(group.parts.discussion.read.coverage().reason).toBe("target-failed");
    current = { ...route, [field]: "different" };
    expect(group.matches()).toBe(false);
    expect(group.parts.body.read.value()).toBeUndefined();
    expect(group.parts.body.read.preview()).toBeUndefined();
    expect(group.parts.body.read.ready()).toBe(false);
    expect(group.parts.discussion.read.retry()).toBe(false);
    expect(subscriptions).toHaveLength(2);
    group.dispose();
    await released();
  });
});
