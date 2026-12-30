import { createRoot, createSignal, flush } from "solid-js";
import { expect, expectTypeOf, it, vi } from "vitest";
import { defineDb, defineListDetail, eq, param, server, view } from "@doeixd/uivm/client";
import { createMemoryHarness } from "@doeixd/uivm/testing";
import { route, routeView } from "@doeixd/uivm/router";
import { createSolidHooks, useDetail } from "@doeixd/uivm/solid";

const db = defineDb({ notes: server<{ id: string; title: string; body: string }>({ key: "id" }) });
const from = { notes: db.tables.notes };
const list = view("notesList", {
  from,
  query: (q, t) => q.from({ notes: t.notes }).select(({ notes }) => ({ id: notes.id, title: notes.title })),
});
const detail = view("note", {
  from, params: { id: param.string("a") },
  query: (q, t, p) => q.from({ notes: t.notes }).where(({ notes }) => eq(notes.id, p.id))
    .select(({ notes }) => ({ id: notes.id, title: notes.title, body: notes.body })),
});
const nav = defineListDetail({ list, detail, params: note => ({ id: note.id }), preview: "auto" });
const page = route("/note/:id").views(({ params }) => ({
  note: routeView(detail).withParams({ id: params.id }).required().previewFrom(nav),
}));
function fixture(title = "Alpha") {
  return createMemoryHarness({
    tables: db, views: [list, detail],
    initialData: { notes: [{ id: "a", title, body: "Full text" }, { id: "b", title: "Beta", body: "" }] },
  });
}

it("shares the normal Solid mount with typed and automatic previews, including a reactive client switch", async () => {
  const a = fixture(), b = fixture("Other");
  const [current, change] = createSignal(a.client);
  const [id, setId] = createSignal("a");
  const hooks = createSolidHooks(current);
  const source = a.client.mount(list);
  await a.flush();
  const mount = vi.spyOn(a.client, "mount");
  const { auto, note, stop } = createRoot(stop => {
    const options = { params: () => ({ id: id() }), parkMs: 0 };
    const auto = hooks.useView(detail, { ...options, preview: "auto" });
    const note = hooks.useDetail(nav, options);
    return { auto, note, stop };
  });
  expect(mount).toHaveBeenCalledTimes(1);
  expect(note.preview()).toEqual({ id: "a", title: "Alpha" });
  expectTypeOf(note.preview()?.title).toEqualTypeOf<string | undefined>();
  // @ts-expect-error A list preview cannot supply the body
  expect(note.preview()?.body).toBeUndefined();
  expect(auto.preview()).toEqual(note.preview());
  expect(auto.coverage().source).toBe("notesList");
  expect(note.field("body")).toEqual({ available: false });
  expect(note.value()).toBeUndefined();
  expect(note.ready()).toBe(false);
  await a.flush();
  flush();
  expect(note.value()?.body).toBe("Full text");
  setId("b");
  flush();
  expect(note.preview()?.title).toBe("Beta");
  expect(note.value()).toBeUndefined();
  await a.flush();
  expect(note.field("body")).toEqual({ available: true, value: "" });
  change(b.client);
  flush();
  expect(note.preview()).toBeUndefined();
  expect(auto.value()).toBeUndefined();
  await b.flush();
  expect(note.value()?.title).toBe("Beta");
  stop();
  source.dispose();
  await a.dispose();
  await b.dispose();
});

it("borrows a route mount and respects a confirmed empty result", async () => {
  const h = fixture();
  const target = h.client.mount(detail, { params: { id: "missing" } });
  const release = vi.spyOn(target, "dispose");
  const { note, stop } = createRoot(stop => ({
    stop, note: useDetail(nav, { client: h.client, params: { id: "missing" }, target }),
  }));
  await h.flush();
  expect(note.ready()).toBe(true);
  expect(note.preview()).toBeUndefined();
  stop();
  expect(release).not.toHaveBeenCalled();
  target.dispose();
  await h.dispose();
});

it("resolves a contract preview without a second detail mount", async () => {
  const h = fixture();
  const source = h.client.mount(list);
  await h.flush();
  const mount = vi.spyOn(h.client, "mount");
  const { surface, stop } = createRoot(stop => ({
    stop, surface: createSolidHooks(h.client).useSurface(page, { params: { id: "a" }, parkMs: 0 }),
  }));
  await vi.waitFor(() => expect(surface.views.note?.preview()?.title).toBe("Alpha"));
  expect(mount).toHaveBeenCalledTimes(1);
  stop();
  source.dispose();
  await h.dispose();
});


it("uses default parameters and never walks sibling rows to resolve a dialog", async () => {
  const h = fixture();
  const source = h.client.mount(list);
  await h.flush();
  const keys = vi.spyOn(source.rows, "keys");
  const { dialog, stop } = createRoot(stop => ({
    stop, dialog: createSolidHooks(h.client).useView(detail, { preview: "auto", parkMs: 0 }),
  }));
  expect(dialog.preview()?.title).toBe("Alpha");
  expect(dialog.preview()).toBe(dialog.preview());
  expect(keys).not.toHaveBeenCalled();
  await h.flush();
  expect(dialog.ready()).toBe(true);
  expect(dialog.value()?.body).toBe("Full text");
  stop();
  source.dispose();
  await h.dispose();
});
