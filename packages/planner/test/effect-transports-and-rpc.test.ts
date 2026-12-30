// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  Cause,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Scope,
} from "effect";
import { Socket, SocketServer } from "effect/socket";
import {
  RpcClient,
  RpcSerialization,
  RpcServer,
  RpcTest,
} from "effect/rpc";
import type { Worker, WorkerRunner } from "effect/workers";
import { AsyncResult } from "@doeixd/uivm-core";
import {
  createClient,
  createServer,
  defineAction,
  defineView,
  implementAction,
  table,
} from "../src/index.js";
import { getTransportRouting } from "../src/transport-internal.js";
import {
  fromEffectSocket,
  fromEffectSocketServer,
  type EffectSocketServer,
} from "../src/effect/socket.js";
import {
  fromEffectWorker,
  fromEffectWorkerRunner,
} from "../src/effect/worker.js";
import {
  UivmRpcGroupV2,
  createUivmRpcGroup,
  createUivmRpcServerBridge,
  fromEffectRpcClient,
  fromEffectRpcProtocol,
} from "../src/effect/rpc.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 5,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await wait(stepMs);
  }
}

interface Todo {
  id: string;
  tenantId: string;
  title: string;
  done: boolean;
}

interface AuthSession {
  readonly tenantId: string;
  readonly userId: string;
}

function makeTodoApp(
  serverTransport: import("../src/index.js").Transport,
  opts?: { readonly authByTenant?: boolean },
) {
  const todos = table<Todo>("todos", {
    key: "id",
    ...(opts?.authByTenant
      ? {
          scope: ({ session }) => {
            const s = session as AuthSession | undefined;
            return (row) => !s || row.tenantId === s.tenantId;
          },
        }
      : {}),
  });

  const pagedTodos = defineView({
    name: "pagedTodos",
    tables: { todos },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .select(({ todos: r }) => ({
          id: r.id,
          tenantId: r.tenantId,
          title: r.title,
          done: r.done,
        }))
        .orderBy(({ todos: r }) => r.id)
        .limit(2),
  });

  const allTodos = defineView({
    name: "allTodos",
    tables: { todos },
    query: (q, t) =>
      q
        .from({ todos: t.todos })
        .select(({ todos: r }) => ({
          id: r.id,
          tenantId: r.tenantId,
          title: r.title,
          done: r.done,
        }))
        .orderBy(({ todos: r }) => r.id),
  });

  const pingAction = defineAction<{ msg: string }, { echoed: string }>({
    name: "ping",
  });

  const server = createServer({
    transport: serverTransport,
    views: [pagedTodos, allTodos],
    tables: [todos],
    actions: [
      implementAction(pingAction, {
        handler: async ({ input }) => ({
          echoed: `pong:${input.msg}`,
        }),
      }),
    ],
    initialData: {
      todos: [
        { id: "t1", tenantId: "tenant-A", title: "One", done: false },
        { id: "t2", tenantId: "tenant-A", title: "Two", done: false },
        { id: "t3", tenantId: "tenant-A", title: "Three", done: false },
        { id: "t4", tenantId: "tenant-A", title: "Four", done: false },
        ...(opts?.authByTenant
          ? [{ id: "b1", tenantId: "tenant-B", title: "Beta", done: false }]
          : []),
      ],
    },
  });

  return { todos, pagedTodos, allTodos, pingAction, server };
}

// ---------------------------------------------------------------------------
// In-memory Effect Socket + SocketServer harness (with optional fragmentation)
// ---------------------------------------------------------------------------

interface InMemorySocketHarness {
  readonly server: EffectSocketServer;
  readonly connect: () => Socket.Socket;
}

function makeInMemorySocketHarness(options?: {
  /** When set, slices every written Uint8Array into chunks of at most this many bytes. */
  readonly maxChunkBytes?: number;
}): InMemorySocketHarness {
  const maxChunkBytes = options?.maxChunkBytes;
  const acceptedQueue = Effect.runSync(Queue.unbounded<Socket.Socket, Cause.Done>());
  const textEncoder = new TextEncoder();

  const splitChunks = (
    chunk: Uint8Array | string,
  ): ReadonlyArray<Uint8Array | string> => {
    if (maxChunkBytes === undefined) return [chunk];
    const bytes =
      chunk instanceof Uint8Array ? chunk : textEncoder.encode(chunk);
    const out: Uint8Array[] = [];
    for (let i = 0; i < bytes.byteLength; i += maxChunkBytes) {
      out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + maxChunkBytes)).slice());
    }
    return out.length > 0 ? out : [new Uint8Array(0)];
  };

  const makeSocketEnd = (
    inbound: Queue.Queue<Uint8Array | string, Socket.SocketError>,
    outbound: Queue.Queue<Uint8Array | string, Socket.SocketError>,
  ): Socket.Socket => {
    const closePeer = (code = 1000, reason?: string) => {
      Queue.failCauseUnsafe(
        outbound,
        Cause.fail(
          new Socket.SocketError({
            reason: new Socket.SocketCloseError({
              code,
              ...(reason !== undefined ? { closeReason: reason } : {}),
            }),
          }),
        ),
      );
    };

    return Socket.make({
      reader: Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Queue.failCauseUnsafe(
              inbound,
              Cause.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketCloseError({ code: 1000 }),
                }),
              ),
            );
            closePeer(1000, "Reader scope closed");
          }),
        );
        return {
          pull: Queue.take(inbound).pipe(
            Effect.map((item) => [item] as const),
          ),
          upgrade: Socket.SocketUpgradeError.unsupported,
        };
      }),
      writer: Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closePeer(1000, "Writer scope closed");
          }),
        );
        const writeOne = (
          chunk: Uint8Array | string | Socket.CloseEvent,
        ): Effect.Effect<void, Socket.SocketError> =>
          Effect.sync(() => {
            if (Socket.isCloseEvent(chunk)) {
              closePeer(chunk.code, chunk.reason);
              return;
            }
            for (const part of splitChunks(chunk)) {
              Queue.offerUnsafe(outbound, part);
            }
          });
        return {
          write: writeOne,
          writeAll: (chunks) =>
            Effect.forEach(chunks, (c) => writeOne(c), { discard: true }),
        };
      }),
    });
  };

  const connect = (): Socket.Socket => {
    const c2s = Effect.runSync(
      Queue.unbounded<Uint8Array | string, Socket.SocketError>(),
    );
    const s2c = Effect.runSync(
      Queue.unbounded<Uint8Array | string, Socket.SocketError>(),
    );
    const clientSocket = makeSocketEnd(s2c, c2s);
    const serverSocket = makeSocketEnd(c2s, s2c);
    Queue.offerUnsafe(acceptedQueue, serverSocket);
    return clientSocket;
  };

  const server: EffectSocketServer = {
    address: { _tag: "TcpAddress", hostname: "127.0.0.1", port: 0 },
    run: (handler) =>
      Effect.scoped(
        Effect.gen(function* () {
          while (true) {
            const nextSocket = yield* Queue.take(acceptedQueue).pipe(
              Effect.catchIf(Cause.isDone, () => Effect.never),
            );
            yield* Effect.forkScoped(handler(nextSocket).pipe(Effect.ignore));
          }
        }),
      ) as any,
  };

  return { server, connect };
}

// ---------------------------------------------------------------------------
// In-memory Effect Worker + WorkerRunner multi-port harness
// ---------------------------------------------------------------------------

function makeInMemoryWorkerHub() {
  const inbound = Effect.runSync(
    Queue.unbounded<{ readonly portId: number; readonly msg: unknown }, Cause.Done>(),
  );
  const disconnects = Effect.runSync(Queue.unbounded<number>());
  const portQueues = new Map<number, Queue.Queue<unknown, Cause.Done>>();
  const wireMessages: Array<{ readonly dir: "c2s" | "s2c"; readonly payload: unknown }> = [];

  const runner: WorkerRunner.WorkerRunner<unknown, unknown> = {
    disconnects,
    send: (portId, message) =>
      Effect.sync(() => {
        runner.sendUnsafe(portId, message);
      }),
    sendUnsafe: (portId, message) => {
      wireMessages.push({ dir: "s2c", payload: message });
      const q = portQueues.get(portId);
      if (q) Queue.offerUnsafe(q, message);
    },
    run: (handler) =>
      Effect.gen(function* () {
        while (true) {
          const exit = yield* Effect.exit(Queue.take(inbound));
          if (Exit.isFailure(exit)) return;
          const { portId, msg } = exit.value;
          const res = handler(portId, msg);
          if (Effect.isEffect(res)) {
            yield* res.pipe(Effect.ignore);
          }
        }
      }),
  };

  const attachPort = (portId: number): Worker.Worker<unknown, unknown> => {
    const q = Effect.runSync(Queue.unbounded<unknown, Cause.Done>());
    portQueues.set(portId, q);
    return {
      send: (message) =>
        Effect.sync(() => {
          wireMessages.push({ dir: "c2s", payload: message });
          Queue.offerUnsafe(inbound, { portId, msg: message });
        }),
      run: (handler, opts) =>
        Effect.gen(function* () {
          if (opts?.onSpawn) yield* opts.onSpawn;
          while (true) {
            const msg = yield* Queue.take(q).pipe(
              Effect.catchIf(Cause.isDone, () => Effect.never),
            );
            yield* handler(msg);
          }
        }) as any,
    };
  };

  const triggerDisconnect = (portId: number) => {
    const q = portQueues.get(portId);
    if (q) {
      portQueues.delete(portId);
      Queue.endUnsafe(q);
    }
    Queue.offerUnsafe(disconnects, portId);
  };

  const shutdown = () => {
    Queue.endUnsafe(inbound);
    for (const q of portQueues.values()) Queue.endUnsafe(q);
    portQueues.clear();
  };

  return { runner, attachPort, triggerDisconnect, shutdown, wireMessages };
}

// ===========================================================================
// 1. Effect v4 Socket & SocketServer Adapters
// ===========================================================================

describe("Effect v4 Socket & SocketServer adapters", () => {
  for (const [mode, maxChunkBytes] of [
    ["message", undefined],
    ["ndjson", 7],
    ["binary", 5],
  ] as const) {
    it(`syncs subscribe, setLimit, setPriority, mutate, action & cleans up on scope close in "${mode}" mode${maxChunkBytes ? ` (${maxChunkBytes}-byte chunks)` : ""}`, async () => {
      const harness = makeInMemorySocketHarness(
        maxChunkBytes !== undefined ? { maxChunkBytes } : undefined,
      );
      const serverScope = Effect.runSync(Scope.make());
      const clientScope = Effect.runSync(Scope.make());

      let closedConnIds: string[] = [];

      const serverHandle = await Effect.runPromise(
        fromEffectSocketServer<AuthSession>(harness.server, {
          framing: mode,
          authenticate: () => ({
            session: { tenantId: "tenant-A", userId: "u1" },
            sessionKey: "user:u1",
          }),
        }).pipe(Scope.provide(serverScope)),
      );

      getTransportRouting(serverHandle.serverTransport)?.onConnectionClose((id) => {
        closedConnIds.push(id);
      });

      const serverRunFiber = Effect.runFork(serverHandle.run);
      const { todos, pagedTodos, allTodos, pingAction, server } = makeTodoApp(
        serverHandle.serverTransport,
      );

      const clientTransport = await Effect.runPromise(
        fromEffectSocket(harness.connect(), {
          framing: mode,
          maxQueueSize: 128,
        }).pipe(Scope.provide(clientScope)),
      );

      const seenStatuses: string[] = [];
      clientTransport.onStatusChange((s) => seenStatuses.push(s));

      const client = createClient({
        transport: clientTransport,
        views: [pagedTodos, allTodos],
        clientId: `sock-${mode}`,
      });

      // 1. Subscribe to windowed view (.limit(2))
      const mounted = client.mount(pagedTodos);
      await waitFor(() => mounted.rows.keys().length === 2);
      expect(clientTransport.status).toBe("open");
      expect(clientTransport.lastWatermark).toBeDefined();

      // 2. setLimit via loadMore(2)
      mounted.loadMore(2);
      await waitFor(() => mounted.rows.keys().length === 4);
      expect(mounted.rows.keys()).toEqual(["t1", "t2", "t3", "t4"]);

      // 3. setPriority via background preload promoted to user-blocking mount
      const releasePreload = client.preload(allTodos);
      await waitFor(() => server.inspect().activeCuts.length >= 2);
      const mountedAll = client.mount(allTodos);
      await waitFor(() => mountedAll.rows.keys().length === 4);
      if (typeof releasePreload === "function") releasePreload();
      else releasePreload.cancel();

      // 4. mutate
      const tx = client.tx.insert(todos, {
        id: "t5",
        tenantId: "tenant-A",
        title: "Five",
        done: false,
      });
      await tx.settled;
      await waitFor(() => mountedAll.rows.keys().length === 5);
      const row5 = mountedAll.rows.get("t5")!;
      expect(AsyncResult.isSuccess(row5) && row5.value.title).toBe("Five");

      // 5. action
      const actionRes = await client.action(pingAction, { msg: mode }).settled;
      expect(actionRes).toEqual({ echoed: `pong:${mode}` });

      // 6. Disconnect cleanup on client Scope close
      await Effect.runPromise(Scope.close(clientScope, Exit.void));
      expect(clientTransport.status).toBe("closed");
      expect(seenStatuses).toContain("closed");

      await waitFor(
        () => server.inspect().activeCuts.length === 0 && closedConnIds.length === 1,
      );

      mounted.dispose();
      mountedAll.dispose();
      client.dispose();
      server.close();
      await Effect.runPromise(Fiber.interrupt(serverRunFiber));
      await Effect.runPromise(Scope.close(serverScope, Exit.void));
    });
  }
});

// ===========================================================================
// 2. Effect v4 Worker & WorkerRunner Multi-Port Hub
// ===========================================================================

describe("Effect v4 Worker & WorkerRunner multi-port hub", () => {
  it("syncs 2 worker ports against 1 IvmServer and cleans up disconnected ports via runner.disconnects", async () => {
    const hub = makeInMemoryWorkerHub();
    const serverScope = Effect.runSync(Scope.make());
    const scope1 = Effect.runSync(Scope.make());
    const scope2 = Effect.runSync(Scope.make());

    const runnerHandle = await Effect.runPromise(
      fromEffectWorkerRunner<AuthSession>(hub.runner, {
        sessionForPort: (portId) => ({
          session: { tenantId: "tenant-A", userId: `tab-${portId}` },
          sessionKey: `tab:${portId}`,
        }),
      }).pipe(Scope.provide(serverScope)),
    );

    const closedPorts: string[] = [];
    getTransportRouting(runnerHandle.serverTransport)?.onConnectionClose((id) => {
      closedPorts.push(id);
    });

    const runnerFiber = Effect.runFork(runnerHandle.run);
    const { todos, allTodos, server } = makeTodoApp(runnerHandle.serverTransport);

    const t1 = await Effect.runPromise(
      fromEffectWorker(hub.attachPort(1)).pipe(Scope.provide(scope1)),
    );
    const t2 = await Effect.runPromise(
      fromEffectWorker(hub.attachPort(2)).pipe(Scope.provide(scope2)),
    );

    const client1 = createClient({ transport: t1, views: [allTodos], clientId: "tab-1" });
    const client2 = createClient({ transport: t2, views: [allTodos], clientId: "tab-2" });

    const mount1 = client1.mount(allTodos);
    const mount2 = client2.mount(allTodos);

    await waitFor(
      () => mount1.rows.keys().length === 4 && mount2.rows.keys().length === 4,
    );

    // Ensure no raw Effect AsyncResult instances were placed directly on the wire
    for (const msg of hub.wireMessages) {
      if (msg.dir === "s2c" && msg.payload && typeof msg.payload === "object") {
        const p = msg.payload as any;
        if (p.kind === "message" && p.message?.frame?.deltas) {
          for (const d of p.message.frame.deltas) {
            expect(AsyncResult.isAsyncResult(d.value)).toBe(false);
          }
        }
      }
    }

    // Mutate from port 1 -> port 2 sees live sync immediately
    const tx = client1.tx.insert(todos, {
      id: "t5",
      tenantId: "tenant-A",
      title: "Shared From Port 1",
      done: true,
    });
    await tx.settled;
    await waitFor(() => mount2.rows.keys().includes("t5"));
    const synced = mount2.rows.get("t5")!;
    expect(AsyncResult.isSuccess(synced) && synced.value.title).toBe(
      "Shared From Port 1",
    );

    expect(server.inspect().activeCuts.length).toBe(2);

    // Trigger disconnect on port 1 via runner.disconnects queue
    hub.triggerDisconnect(1);
    await waitFor(
      () => closedPorts.length === 1 && server.inspect().activeCuts.length === 1,
    );

    // Port 2 remains alive and can still mutate
    const tx2 = client2.tx.insert(todos, {
      id: "t6",
      tenantId: "tenant-A",
      title: "Still Alive On Port 2",
      done: false,
    });
    await tx2.settled;
    await waitFor(() => mount2.rows.keys().includes("t6"));

    mount1.dispose();
    mount2.dispose();
    client1.dispose();
    client2.dispose();
    server.close();
    hub.shutdown();
    await Effect.runPromise(Scope.close(scope1, Exit.void));
    await Effect.runPromise(Scope.close(scope2, Exit.void));
    await Effect.runPromise(Fiber.interrupt(runnerFiber));
    await Effect.runPromise(Scope.close(serverScope, Exit.void));
  });
});

// ===========================================================================
// 3. Versioned Effect RPC v2 (RpcTest + Session Isolation + Resume + SchemaBinary)
// ===========================================================================

describe("Versioned Effect RPC v2 (UivmRpcGroupV2)", () => {
  it("supports subscribe, setLimit, setPriority, mutate, mutateBatch, action, presence & stream cancellation cleanup via RpcTest", async () => {
    expect(createUivmRpcGroup()).toBe(UivmRpcGroupV2);

    const bridge = createUivmRpcServerBridge();
    const { todos, pagedTodos, allTodos, pingAction, server } = makeTodoApp(
      bridge.serverTransport,
    );

    const closedConns: string[] = [];
    getTransportRouting(bridge.serverTransport)?.onConnectionClose((id) => {
      closedConns.push(id);
    });

    const scopeA = Effect.runSync(Scope.make());
    const scopeB = Effect.runSync(Scope.make());

    const rpcClientA = await Effect.runPromise(
      RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer),
        Scope.provide(scopeA),
      ),
    );
    const rpcClientB = await Effect.runPromise(
      RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer),
        Scope.provide(scopeB),
      ),
    );

    const transportA = await Effect.runPromise(
      fromEffectRpcClient(rpcClientA).pipe(Scope.provide(scopeA)),
    );
    const transportB = await Effect.runPromise(
      fromEffectRpcClient(rpcClientB).pipe(Scope.provide(scopeB)),
    );

    const clientA = createClient({
      transport: transportA,
      views: [pagedTodos, allTodos],
      clientId: "rpc-A",
    });
    const clientB = createClient({
      transport: transportB,
      views: [pagedTodos, allTodos],
      clientId: "rpc-B",
    });

    // 1. subscribe (.limit(2))
    const mountA = clientA.mount(pagedTodos);
    await waitFor(() => mountA.rows.keys().length === 2);

    // 2. setLimit via loadMore
    mountA.loadMore(2);
    await waitFor(() => mountA.rows.keys().length === 4);

    // 3. setPriority via preload -> mount promotion
    const releasePre = clientA.preload(allTodos);
    await waitFor(() => server.inspect().activeCuts.length >= 2);
    const mountAllA = clientA.mount(allTodos);
    await waitFor(() => mountAllA.rows.keys().length === 4);
    if (typeof releasePre === "function") releasePre();
    else releasePre.cancel();

    // 4. mutate
    await clientA.tx.insert(todos, {
      id: "t5",
      tenantId: "tenant-A",
      title: "Single",
      done: false,
    }).settled;
    await waitFor(() => mountAllA.rows.keys().includes("t5"));

    // 5. mutateBatch
    await clientA.tx.batch((tx) => {
      tx.insert(todos, { id: "t6", tenantId: "tenant-A", title: "Batch 1", done: false });
      tx.insert(todos, { id: "t7", tenantId: "tenant-A", title: "Batch 2", done: true });
    }).settled;
    await waitFor(
      () => mountAllA.rows.keys().includes("t6") && mountAllA.rows.keys().includes("t7"),
    );

    // 6. action
    const actionOut = await clientA.action(pingAction, { msg: "rpc-v2" }).settled;
    expect(actionOut).toEqual({ echoed: "pong:rpc-v2" });

    // 7. presence broadcast across clients
    const roomA = clientA.presence<{ cursor: number }>("doc:1", { cursor: 10 });
    const roomB = clientB.presence<{ cursor: number }>("doc:1", { cursor: 20 });
    await waitFor(() => roomB.others().some((p) => p.cursor === 10));
    roomA.set({ cursor: 42 });
    await waitFor(() => roomB.others().some((p) => p.cursor === 42));
    roomA.leave();
    roomB.leave();

    // 8. Stream cancellation cleanup when scopeA closes
    await Effect.runPromise(Scope.close(scopeA, Exit.void));
    await waitFor(() => closedConns.length === 1 && server.inspect().activeCuts.length === 0);

    mountA.dispose();
    mountAllA.dispose();
    clientA.dispose();
    clientB.dispose();
    await Effect.runPromise(Scope.close(scopeB, Exit.void));
    server.close();
    bridge.close();
  });

  it("enforces multi-client session isolation and rejects cross-session connectionToken sends", async () => {
    const bridge = createUivmRpcServerBridge<AuthSession>({
      resolveSession: (headers) => {
        const tenant = headers?.["x-tenant"] ?? "anonymous";
        return {
          session: { tenantId: tenant, userId: `user-${tenant}` },
          sessionKey: `session:${tenant}`,
        };
      },
    });

    const { allTodos, server } = makeTodoApp(bridge.serverTransport, {
      authByTenant: true,
    });

    const scopeA = Effect.runSync(Scope.make());
    const scopeB = Effect.runSync(Scope.make());

    const rpcClientA = await Effect.runPromise(
      RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer),
        Scope.provide(scopeA),
      ),
    );
    const rpcClientB = await Effect.runPromise(
      RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer),
        Scope.provide(scopeB),
      ),
    );

    const transportA = await Effect.runPromise(
      fromEffectRpcClient(rpcClientA, {
        headers: { "x-tenant": "tenant-A" },
      }).pipe(Scope.provide(scopeA)),
    );
    const transportB = await Effect.runPromise(
      fromEffectRpcClient(rpcClientB, {
        headers: { "x-tenant": "tenant-B" },
      }).pipe(Scope.provide(scopeB)),
    );

    const clientA = createClient({
      transport: transportA,
      views: [allTodos],
      clientId: "iso-A",
    });
    const clientB = createClient({
      transport: transportB,
      views: [allTodos],
      clientId: "iso-B",
    });

    const mountA = clientA.mount(allTodos);
    const mountB = clientB.mount(allTodos);

    await waitFor(
      () => mountA.rows.keys().length === 4 && mountB.rows.keys().length === 1,
    );
    expect(mountA.rows.keys()).toEqual(["t1", "t2", "t3", "t4"]);
    expect(mountB.rows.keys()).toEqual(["b1"]);

    // Verify cross-session hijacking of connectionToken is rejected with FORBIDDEN
    const hijackScope = Effect.runSync(Scope.make());
    const readyQueue = await Effect.runPromise(
      rpcClientA["uivm.v2.open"]({}, {
        asQueue: true,
        headers: { "x-tenant": "tenant-A" },
      }).pipe(Scope.provide(hijackScope)),
    );
    const readyPacket = await Effect.runPromise(Queue.take(readyQueue));
    expect(readyPacket.kind).toBe("ready");
    const tokenA = readyPacket.kind === "ready" ? readyPacket.resumeToken : "";

    const hijackExit = await Effect.runPromiseExit(
      rpcClientB["uivm.v2.send"](
        {
          connectionToken: tokenA,
          message: { type: "resync", lastWatermark: "0" },
        },
        { headers: { "x-tenant": "tenant-B" } },
      ),
    );
    expect(Exit.isFailure(hijackExit)).toBe(true);
    if (Exit.isFailure(hijackExit)) {
      const err = Cause.squash(hijackExit.cause) as any;
      expect(err._tag).toBe("UivmProtocolError");
      expect(err.code).toBe("FORBIDDEN");
    }

    await Effect.runPromise(Scope.close(hijackScope, Exit.void));
    mountA.dispose();
    mountB.dispose();
    clientA.dispose();
    clientB.dispose();
    await Effect.runPromise(Scope.close(scopeA, Exit.void));
    await Effect.runPromise(Scope.close(scopeB, Exit.void));
    server.close();
    bridge.close();
  });

  it("supports gap-free reconnect resume and @resync fallback on history eviction", async () => {
    // Part A: Gap-free reconnect resume within historySize
    const bridge = createUivmRpcServerBridge({
      reconnectLeaseMs: 5_000,
      historySize: 32,
    });
    const { todos, allTodos, server } = makeTodoApp(bridge.serverTransport);
    const scope = Effect.runSync(Scope.make());

    const rpcClient = await Effect.runPromise(
      RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer),
        Scope.provide(scope),
      ),
    );
    const transport = await Effect.runPromise(
      fromEffectRpcClient(rpcClient).pipe(Scope.provide(scope)),
    );

    const receivedCutIds: string[] = [];
    transport.onMessage((msg: any) => {
      if (msg?.type === "frame") receivedCutIds.push(msg.frame.cutId);
    });

    const client = createClient({
      transport,
      views: [allTodos],
      clientId: "resume-client",
    });
    const mount = client.mount(allTodos);
    await waitFor(() => mount.rows.keys().length === 4);

    // Reconnect while lease is warm — should resume without @resync
    transport.reconnect();
    await waitFor(() => transport.status === "open");

    // Mutate after reconnect and verify seamless sync
    await client.tx.insert(todos, {
      id: "t5",
      tenantId: "tenant-A",
      title: "After Resume",
      done: false,
    }).settled;
    await waitFor(() => mount.rows.keys().includes("t5"));
    expect(receivedCutIds).not.toContain("@resync");

    mount.dispose();
    client.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    server.close();
    bridge.close();

    // Part B: @resync fallback when history is evicted (historySize: 1)
    const smallBridge = createUivmRpcServerBridge({
      reconnectLeaseMs: 5_000,
      historySize: 1,
    });
    const smallApp = makeTodoApp(smallBridge.serverTransport);
    const smallScope = Effect.runSync(Scope.make());
    const smallRpc = await Effect.runPromise(
      RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(smallBridge.handlersLayer),
        Scope.provide(smallScope),
      ),
    );

    // Open initial stream, capture token & cursor, then close stream so frames get evicted
    const firstStreamScope = Effect.runSync(Scope.make());
    const q1 = await Effect.runPromise(
      smallRpc["uivm.v2.open"]({}, { asQueue: true }).pipe(
        Scope.provide(firstStreamScope),
      ),
    );
    const ready1 = await Effect.runPromise(Queue.take(q1));
    expect(ready1.kind).toBe("ready");
    const token = ready1.kind === "ready" ? ready1.resumeToken : "";
    const gen = ready1.kind === "ready" ? ready1.generation : "";

    // Subscribe to allTodos and consume initial frame (seq=1)
    await Effect.runPromise(
      smallRpc["uivm.v2.send"]({
        connectionToken: token,
        message: {
          type: "subscribe",
          cutId: "cut-resync",
          view: "allTodos",
          params: {},
        },
      }),
    );
    const initialFrame = await Effect.runPromise(Queue.take(q1));
    expect(initialFrame.kind).toBe("message");
    const seq1 = initialFrame.kind === "message" ? initialFrame.sequence! : 0;
    expect(seq1).toBeGreaterThan(0);

    // Close first stream (enters reconnect lease), then mutate server across 3 distinct flushes so seq1 is evicted from historySize=1
    await Effect.runPromise(Scope.close(firstStreamScope, Exit.void));
    await wait(20);
    smallApp.server.insert("todos", {
      id: "m1",
      tenantId: "tenant-A",
      title: "M1",
      done: false,
    });
    await wait(10);
    smallApp.server.insert("todos", {
      id: "m2",
      tenantId: "tenant-A",
      title: "M2",
      done: false,
    });
    await wait(10);
    smallApp.server.insert("todos", {
      id: "m3",
      tenantId: "tenant-A",
      title: "M3",
      done: false,
    });
    await wait(10);

    // Resume with stale cursor { generation: gen, sequence: seq1 } -> server emits ready(resumed:false) + @resync!
    const resumeScope = Effect.runSync(Scope.make());
    const q2 = await Effect.runPromise(
      smallRpc["uivm.v2.open"](
        { resumeToken: token, cursor: { generation: gen, sequence: seq1 } },
        { asQueue: true },
      ).pipe(Scope.provide(resumeScope)),
    );
    const ready2 = await Effect.runPromise(Queue.take(q2));
    expect(ready2.kind).toBe("ready");
    if (ready2.kind === "ready") {
      expect(ready2.resumed).toBe(false);
    }
    const resyncPacket = await Effect.runPromise(Queue.take(q2));
    expect(resyncPacket.kind).toBe("message");
    if (resyncPacket.kind === "message") {
      expect(resyncPacket.message.frame.cutId).toBe("@resync");
    }

    await Effect.runPromise(Scope.close(resumeScope, Exit.void));
    await Effect.runPromise(Scope.close(smallScope, Exit.void));
    smallApp.server.close();
    smallBridge.close();
  });

  it("round-trips UivmRpcGroupV2 cleanly over RpcSerialization.layerSchemaBinary() via fromEffectRpcProtocol", async () => {
    const harness = makeInMemorySocketHarness();
    const bridge = createUivmRpcServerBridge();
    const { todos, allTodos, pingAction, server } = makeTodoApp(
      bridge.serverTransport,
    );

    const binarySer = RpcSerialization.layerSchemaBinary();

    const serverLayer = RpcServer.layer(UivmRpcGroupV2).pipe(
      Layer.provide(bridge.handlersLayer),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(
        Layer.succeed(SocketServer.SocketServer, harness.server),
      ),
      Layer.provide(binarySer),
    );

    const clientProtocolLayer = RpcClient.layerProtocolSocket().pipe(
      Layer.provide(Layer.succeed(Socket.Socket, harness.connect())),
      Layer.provide(binarySer),
    );

    const serverScope = Effect.runSync(Scope.make());
    const clientScope = Effect.runSync(Scope.make());

    // Start the SchemaBinary RPC server and keep the client protocol scoped to clientScope
    await Effect.runPromise(
      Layer.buildWithScope(serverLayer, serverScope),
    );
    const clientProtocolCtx = await Effect.runPromise(
      Layer.buildWithScope(clientProtocolLayer, clientScope),
    );

    // Build ManagedTransport via fromEffectRpcProtocol over SchemaBinary socket protocol
    const transport = await Effect.runPromise(
      fromEffectRpcProtocol().pipe(
        Effect.provide(clientProtocolCtx),
        Scope.provide(clientScope),
      ),
    );

    const client = createClient({
      transport,
      views: [allTodos],
      clientId: "binary-rpc-client",
    });

    const mount = client.mount(allTodos);
    await waitFor(() => mount.rows.keys().length === 4);

    // Mutate & verify BigInt watermark + AsyncResult round-trip through SchemaBinary RPC
    await client.tx.insert(todos, {
      id: "bin-1",
      tenantId: "tenant-A",
      title: "SchemaBinary RPC Row",
      done: true,
    }).settled;
    await waitFor(() => mount.rows.keys().includes("bin-1"));
    const row = mount.rows.get("bin-1")!;
    expect(AsyncResult.isSuccess(row) && row.value.title).toBe(
      "SchemaBinary RPC Row",
    );
    expect(typeof transport.lastWatermark).toBe("bigint");

    // Action round-trip through SchemaBinary RPC
    const actionOut = await client.action(pingAction, { msg: "schema-binary" }).settled;
    expect(actionOut).toEqual({ echoed: "pong:schema-binary" });

    mount.dispose();
    client.dispose();
    await Effect.runPromise(Scope.close(clientScope, Exit.void));
    await Effect.runPromise(Scope.close(serverScope, Exit.void));
    server.close();
    bridge.close();
  });
});
