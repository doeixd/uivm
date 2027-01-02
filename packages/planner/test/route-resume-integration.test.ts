// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { AsyncResult, parseDeltaFrame, stringifyDeltaFrame } from "@doeixd/uivm-core";
import { createClient } from "../src/client.js";
import { createServer, type IvmServer } from "../src/server.js";
import { createInMemoryTransport } from "../src/transport.js";
import { decodeClientMessage } from "../src/protocol/messages.js";
import { createRouteResumeClient } from "../src/pipeline/route-resume-client.js";
import { createRouteResumeServer } from "../src/pipeline/route-resume-server.js";
import { memoryRouteStorage, persistRouteDeltas, type RouteStorage } from "../src/persistence.js";
import { table } from "../src/query.js";
import { view } from "../src/view-builder.js";

const tasks = table<{ id: string; title: string }>("tasks", { key: "id" });
const list = view("tasksList", {
  from: { tasks },
  query: (q, t) => q.from({ tasks: t.tasks })
    .select(({ tasks: r }) => ({ id: r.id, title: r.title })).orderBy(({ tasks: r }) => r.id),
});
const views = [list.name];
const initialData = { tasks: ["1", "2", "3", "4"].map(id => ({ id, title: id.repeat(256) })) };
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function server(routeResume = createRouteResumeServer({ views }), scoped = false) {
  const instance = createServer({
    views: [list], tables: [tasks], initialData, routeResume,
    ...(scoped && { scope: () => (row: Readonly<Record<string, unknown>>) => row.id === "2" }),
  });
  cleanup.push(() => instance.close());
  return instance;
}

async function connect(instance: IvmServer, storage: RouteStorage) {
  const transport = createInMemoryTransport();
  const send = transport.client.send, deliver = transport.server.send;
  const offers: (string | undefined)[] = [];
  transport.client.send = msg => {
    if (msg.type !== "subscribe") return send(msg);
    const parsed = decodeClientMessage(JSON.parse(JSON.stringify(msg)));
    if (parsed.type === "subscribe") offers.push(parsed.routeResume);
    send(parsed);
  };
  transport.server.send = msg => deliver(msg.type === "frame"
    ? { type: "frame", frame: parseDeltaFrame(stringifyDeltaFrame(msg.frame)) } : msg);
  const detach = instance.attachTransport(transport.server);
  const onResume = vi.fn();
  const resume = createRouteResumeClient({ views, onResume });
  const client = createClient({ views: [list], transport: resume.wrap(transport.client) });
  const cache = persistRouteDeltas(client, {
    key: "tasks", scope: "public", version: 1, views, adapter: resume.storage(storage),
  });
  const dispose = () => { cache.dispose(); client.dispose(); detach(); };
  cleanup.push(dispose);
  await cache.ready;
  const mounted = client.mount(list);
  const preview = mounted.rows.keys().slice();
  await transport.idle();
  await cache.flush();
  const title = (id: string) => {
    const entry = mounted.rows.get(id);
    return entry && AsyncResult.isSuccess(entry) ? entry.value.title : undefined;
  };
  return { mounted, title, preview, offers, onResume, idle: () => transport.idle(), dispose };
}

it("reconciles offline changes and continues receiving ordinary live deltas on the same cut", async () => {
  const db = server(), storage = memoryRouteStorage();
  const cold = await connect(db, storage);
  expect(cold.offers).toEqual([""]);
  cold.dispose();
  db.delete(tasks, "1");
  db.update(tasks, "2", { id: "2", title: "edited" });
  db.insert(tasks, { id: "5", title: "new" });
  const next = await connect(db, storage);
  expect(next.preview).toEqual(["1", "2", "3", "4"]);
  expect(next.onResume).toHaveBeenCalledWith(list.name, 2, 2);
  expect(next.mounted.rows.keys()).toEqual(["2", "3", "4", "5"]);
  expect(next.title("2")).toBe("edited");
  expect(next.title("3")).toBe("3".repeat(256));
  expect(next.title("5")).toBe("new");
  next.dispose();
  const again = await connect(db, storage);
  expect(again.onResume).toHaveBeenCalledWith(list.name, 4, 0);
  db.delete(tasks, "4");
  db.update(tasks, "5", { id: "5", title: "live" });
  await again.idle();
  expect(again.mounted.rows.keys()).toEqual(["2", "3", "5"]);
  expect(again.title("5")).toBe("live");
  expect(again.offers).toHaveLength(1);
});

it("derives the offer from the actual saved values and replaces a locally altered row", async () => {
  const db = server(), storage = memoryRouteStorage();
  (await connect(db, storage)).dispose();
  const read = storage.read;
  storage.read = async scope => {
    const entries = await read(scope);
    entries[0]!.rows.find(row => row.key === "1")!.value.title = "local edit";
    return entries;
  };
  const fresh = await connect(db, storage);
  expect(fresh.offers[0]).toHaveLength(64);
  expect(fresh.onResume).not.toHaveBeenCalled();
  expect(fresh.title("1")).toBe("1".repeat(256));
});

it("falls back to an authorized full frame after restart or when a scoped query sees a historical offer", async () => {
  const history = createRouteResumeServer({ views });
  const storage = memoryRouteStorage();
  (await connect(server(history), storage)).dispose();
  const fresh = await connect(server(), storage);
  expect(fresh.offers[0]).toHaveLength(64);
  expect(fresh.onResume).not.toHaveBeenCalled();
  expect(fresh.mounted.rows.keys()).toEqual(["1", "2", "3", "4"]);
  fresh.dispose();
  const scoped = await connect(server(history, true), storage);
  expect(scoped.offers[0]).toHaveLength(64);
  expect(scoped.onResume).not.toHaveBeenCalled();
  expect(scoped.mounted.rows.keys()).toEqual(["2"]);
});
