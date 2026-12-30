import { createRoot, createSignal, flush } from "solid-js";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { createInMemoryTransport, defineDb, defineSurface, eq, param, server, view } from "@doeixd/uivm/client";
import { createSolidHooks, useView } from "@doeixd/uivm/solid";

const db = defineDb({ tasks: server<{ id: string; title: string; project: string }>({ key: "id" }) });
const tasks = view("tasks", {
  from: { tasks: db.tables.tasks },
  params: { project: param.string("one") },
  query: (q, t, p) => q.from({ tasks: t.tasks })
    .where(({ tasks }) => eq(tasks.project, p.project))
    .select(({ tasks }) => ({ id: tasks.id, title: tasks.title })),
});
const board = defineSurface({ views: { tasks } }, () => null);

function makeClient() {
  return db.createClient({ transport: createInMemoryTransport().client, views: [tasks] });
}

// Compile this file with tsc as well as running the lifecycle tests below.
function checkTypes(client: ReturnType<typeof makeClient>) {
  const hooks = createSolidHooks(client);
  expectTypeOf(hooks.useClient()).toEqualTypeOf(client);
  const list = hooks.useView(tasks, { params: { project: () => "one" } });
  expectTypeOf(list.row("1").value()?.title).toEqualTypeOf<string | undefined>();
  hooks.useView(tasks, { params: () => ({ project: "one" }) });
  const surface = hooks.useSurface(board, { params: { project: "one" } });
  expectTypeOf(surface.views.tasks.value()?.title).toEqualTypeOf<string | undefined>();
  expectTypeOf(surface.params().project).toEqualTypeOf<string>();
  const reactive = createSolidHooks(() => client);
  expectTypeOf(reactive.useSurface(board)().views.tasks.value()?.title).toEqualTypeOf<string | undefined>();
  // @ts-expect-error only projected columns exist
  list.row("1").value()?.project;
  // @ts-expect-error wrong parameter type
  hooks.useView(tasks, { params: { project: 42 } });
  // @ts-expect-error typo in the parameter name
  hooks.useView(tasks, { params: { projet: "one" } });
  // @ts-expect-error wrong accessor result
  reactive.useView(tasks, { params: () => ({ project: false }) });
  // @ts-expect-error factory clients cannot be overridden per hook
  hooks.useView(tasks, { client });
  // @ts-expect-error the surface is bound too
  hooks.useSurface(board, { client });
}

describe("createSolidHooks", () => {
  it("binds without a provider and shares mounts with standalone hooks", () => {
    const client = makeClient();
    const spy = vi.spyOn(client, "mount");
    const hooks = createSolidHooks(client);
    expect(spy).not.toHaveBeenCalled();
    const stop = createRoot(dispose => {
      expect(hooks.useClient()).toBe(client);
      const list = hooks.useView(tasks, { parkMs: 0 });
      const surface = hooks.useSurface(board, { parkMs: 0 });
      expect(surface.views.tasks.mounted).toBe(list.mounted);
      expect(useView(tasks, { client, parkMs: 0 }).mounted).toBe(list.mounted);
      expect(spy).toHaveBeenCalledTimes(1);
      return dispose;
    });
    stop();
    client.dispose();
  });

  it("shares the current mount with a standalone client accessor", () => {
    const a = makeClient(), b = makeClient();
    const [current, change] = createSignal(a);
    const hooks = createSolidHooks(current);
    const { bound, standalone, stop } = createRoot(stop => ({
      bound: hooks.useView(tasks, { parkMs: 0 }),
      standalone: useView(tasks, { client: current, parkMs: 0 }),
      stop,
    }));
    const original = bound.mounted;
    expect(standalone.mounted).toBe(original);
    change(b);
    flush();
    expect(bound.mounted).not.toBe(original);
    expect(standalone.mounted).toBe(bound.mounted);
    stop();
    a.dispose();
    b.dispose();
  });

  it("switches the entire surface and releases the old owner", () => {
    const a = makeClient(), b = makeClient();
    const [current, change] = createSignal(a);
    const hooks = createSolidHooks(current);
    const { read, stop } = createRoot(stop => ({ read: hooks.useSurface(board, { parkMs: 0 }), stop }));
    const first = read();
    const release = vi.spyOn(first.views.tasks.mounted, "dispose");
    change(b);
    flush();
    const second = read();
    expect(hooks.useClient()).toBe(b);
    expect(second.views.tasks.mounted).not.toBe(first.views.tasks.mounted);
    expect(release).toHaveBeenCalledTimes(1);
    const last = vi.spyOn(second.views.tasks.mounted, "dispose");
    stop();
    expect(last).toHaveBeenCalledTimes(1);
    a.dispose();
    b.dispose();
  });
});
