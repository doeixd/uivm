// @vitest-environment node
import { Socket } from "effect/socket";
import { createWebSocketTransport } from "../src/transports/websocket.js";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { Deferred, Effect, Exit, Layer, Queue, Scope } from "effect";
import { FetchHttpClient, HttpEffect } from "effect/http";
import { RpcClient, RpcSerialization, RpcServer, RpcTest } from "effect/rpc";
import { Worker, WorkerRunner } from "effect/workers";
import { MessageChannel } from "node:worker_threads";
import { UivmRpcGroupV2, createUivmRpcServerBridge, fromEffectRpcProtocol } from "../src/effect/rpc.js";
import { createConnectionHub } from "../src/transports/internal/connection-hub.js";
import { getTransportRouting } from "../src/transport-internal.js";
import { createWebSocketTransportHandler } from "../src/transports/websocket-server.js";
import { fromMessagePort } from "../src/transports/message-port.js";
import { createBinaryCodec, createBinaryStreamDecoder } from "../src/codecs/binary.js";
import { createJsonPacketCodec, createNdjsonPacketDecoder, createStructuredPacketCodec } from "../src/protocol/codec.js";
import { createDurableObjectTransportHandler } from "../src/cloudflare/durable-object.js";
import { fromEffectWorker } from "../src/effect/worker.js";
import { fromEffectSocket } from "../src/effect/socket.js";
import type { ServerPacket } from "../src/protocol/envelope.js";

const hello = { kind: "hello", version: 1 } as const;
const ready = { kind: "ready", version: 1, generation: "g", resumed: false, resumeToken: "t" } as const;
const session = { sessionKey: "k", session: {} };
const subscribe = { type: "subscribe", cutId: "one", params: {}, view: "v" } as const;
const unsubscribe = { type: "unsubscribe", cutId: "one" } as const;
const frame = (cutId: string) => ({ type: "frame", frame: { cutId, watermark: 1n, deltas: [] } } as const);

describe("Connection lifetime and recovery", () => {
  it.each([true, false])("drains terminal results after resync (cursor %s)", (withCursor) => {
    const hub = createConnectionHub({ historySize: 1, reconnectLeaseMs: 5000 });
    const handle = hub.attachPeer({ send() {}, close() {} }, session);
    handle.receive(hello);
    const routing = getTransportRouting(hub.serverTransport)!;
    const close = vi.fn();
    routing.onConnectionClose(close);
    handle.disconnect();
    for (const cut of ["one", "one", "@ack", "@action"]) routing.sendTo(handle.getConnId()!, frame(cut));
    const packets: ServerPacket[] = [];
    const resumed = hub.attachPeer({ send: p => packets.push(p), close() {} }, session);
    resumed.receive({ ...hello, resumeToken: handle.getResumeToken(),
      cursor: withCursor ? { generation: hub.generation, sequence: 0 } : undefined });
    expect(packets.map(p => p.kind === "ready" ? "ready" : p.message.frame.cutId))
      .toEqual(["ready", "@resync", "@ack", "@action"]);
    hub.close();
    expect(close).toHaveBeenCalledExactlyOnceWith(handle.getConnId());
  });

  it("drops deferred inbound subscriptions belonging to expired peers", () => {
    const hub = createConnectionHub();
    const handle = hub.attachPeer({ send() {}, close() {} }, session);
    handle.receive(hello);
    handle.receive({ kind: "message", message: subscribe });
    handle.disconnect();
    const receive = vi.fn();
    hub.serverTransport.onMessage(receive);
    expect(receive).not.toHaveBeenCalled();
    hub.close();
  });

  it("decodes ws text buffers and closes accepted sockets even before hello", () => {
    const socket = () => Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
    const handler = createWebSocketTransportHandler();
    const a = socket(), b = socket();
    handler.accept(a, session);
    handler.accept(b, session);
    a.emit("message", Buffer.from(JSON.stringify(hello)), false);
    expect(JSON.parse(a.send.mock.calls[0]![0]).kind).toBe("ready");
    handler.close();
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).toHaveBeenCalledOnce();
  });

  it("decodes interleaved Blob and text packets in order and checks projected wire bytes", async () => {
    let ws!: MockSocket;
    class MockSocket extends EventTarget {
      readyState = 1;
      send = vi.fn();
      close = vi.fn();
      constructor() { super(); ws = this; }
    }
    const client = createWebSocketTransport({
      url: "ws://test/", webSocketCtor: MockSocket, maxBufferedBytes: 120,
    });
    const received: string[] = [];
    client.onMessage(message => received.push(message.frame.cutId));
    const codec = createJsonPacketCodec();
    ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(ready) }));
    const encode = (id: string) => codec.encode({ kind: "message", message: frame(id) });
    ws.dispatchEvent(new MessageEvent("message", { data: new Blob([encode("a")]) }));
    ws.dispatchEvent(new MessageEvent("message", { data: encode("b") }));
    await vi.waitFor(() => expect(received).toEqual(["a", "b"]));
    client.send({ ...subscribe, view: "é".repeat(60) });
    expect(received.at(-1)).toBe("@controlError");
    expect(ws.send).toHaveBeenCalledOnce();
    client.close();
  });

  it("drains the port queue before open listeners send new messages", () => {
    const port = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
    const client = fromMessagePort(port);
    client.send(subscribe);
    client.onStatusChange!(status => { if (status === "open") client.send(unsubscribe); });
    port.emit("message", ready);
    expect(port.postMessage.mock.calls.slice(1).map(([p]) => p.message.type)).toEqual(["subscribe", "unsubscribe"]);
    client.close();
  });

  it("reports failures after failed hello and closes a silent owned port", () => {
    vi.useFakeTimers();
    try {
      const port = { postMessage: vi.fn().mockImplementationOnce(() => { throw Error("hello"); }), close: vi.fn() };
      const client = fromMessagePort(port, { heartbeatMs: 10 });
      const receive = vi.fn();
      client.onMessage(receive);
      client.send(subscribe);
      expect(receive.mock.calls[0]![0].frame.cutId).toBe("@controlError");
      vi.advanceTimersByTime(30);
      client.close();
      expect(port.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Portable framing", () => {
  it("preserves nested portable action inputs across all standard wire representations", () => {
    const packet = {
      kind: "message",
      message: {
        type: "action", action: "do", clientSeq: 1,
        input: { data: [null, true, 1.5, "string", { nested: ["ok"] }] },
      },
    } as const;
    const json = createJsonPacketCodec();
    const structured = createStructuredPacketCodec();
    const binary = createBinaryCodec();
    expect(json.decode(json.encode(packet))).toEqual(packet);
    expect(binary.decode(binary.encode(packet))).toEqual(packet);
    expect(structured.decode(structuredClone(structured.encode(packet)))).toEqual(packet);
  });

  it("does not alias the original Node buffer between pushes", () => {
    const decoder = createNdjsonPacketDecoder();
    const bytes = Buffer.from(JSON.stringify(hello));
    decoder.push(bytes);
    bytes.fill(0);
    expect(decoder.push(Buffer.from("\n"))).toEqual([hello]);
  });

  it.each([2, 256])("applies identical maxFrameSize boundaries (token length %i)", size => {
    const packet = { ...hello, resumeToken: "x".repeat(size) };
    const bytes = createBinaryCodec().encode(packet);
    const maxFrameSize = bytes.length - 1;
    expect(() => createBinaryStreamDecoder({ maxFrameSize }).push(bytes)).toThrow();
    expect(() => createBinaryCodec({ maxFrameSize }).decode(bytes)).toThrow();
    expect(createBinaryStreamDecoder({ maxFrameSize: bytes.length }).push(bytes)).toEqual([packet]);
  });
});

describe("Durable Object wake", () => {
  const socket = () => ({
    send: vi.fn(), close: vi.fn(), serializeAttachment: vi.fn(),
    deserializeAttachment: () => ({ connId: "", sessionKey: "k", resumeToken: "", generation: "old" }),
  });

  it("invalidates pending restoration while reviving passive peers", async () => {
    const a = socket(), b = socket();
    const handler = createDurableObjectTransportHandler({
      state: { getWebSockets: () => [a, b] }, restoreSession: async () => ({}),
    });
    const receive = vi.fn();
    handler.serverTransport.onMessage(receive);
    const wake = handler.restoreSockets();
    const message = handler.webSocketMessage(a, JSON.stringify({ kind: "message", message: subscribe }));
    handler.webSocketClose(a);
    await Promise.all([wake, message]);
    expect(receive).not.toHaveBeenCalled();
    expect(a.send).not.toHaveBeenCalled();
    expect(a.serializeAttachment).not.toHaveBeenCalled();
    expect(b.send).toHaveBeenCalledOnce();
    expect(JSON.parse(b.send.mock.calls[0]![0]).message.frame.cutId).toBe("@resync");
    handler.close();
  });

  it.each([1, 2])("reports failed attachment persistence on write %i", async failure => {
    const ws = socket();
    const onError = vi.fn();
    ws.serializeAttachment.mockImplementation(() => {
      if (ws.serializeAttachment.mock.calls.length === failure) throw Error("storage");
    });
    const handler = createDurableObjectTransportHandler({ state: {}, restoreSession: () => ({}), onError });
    handler.accept(ws, session);
    await handler.webSocketMessage(ws, JSON.stringify(hello));
    expect(onError).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledOnce();
    handler.close();
  });
});

describe("Effect reconnection", () => {
  it("builds a fresh queue after the worker reader dies", async () => {
    const scope = Effect.runSync(Scope.make());
    let runs = 0;
    const sent: unknown[] = [];
    const client = await Effect.runPromise(fromEffectWorker({
      send: message => Effect.sync(() => { sent.push(message); }),
      run: handler => Effect.suspend(() => ++runs === 1 ? Effect.die("reader") :
        Effect.andThen(handler(ready), Effect.never)),
    }).pipe(Scope.provide(scope)));
    try {
      await vi.waitFor(() => expect(client.status).toBe("error"));
      client.reconnect();
      client.send(subscribe);
      await vi.waitFor(() => expect(client.status).toBe("open"));
      await vi.waitFor(() => expect(sent.slice(-2)).toEqual([hello, { kind: "message", message: subscribe }]));
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("cancels pending socket acquisition on close and never publishes a new connection", async () => {
    const scope = Effect.runSync(Scope.make());
    let acquisitions = 0;
    let finalized = 0;
    let hellos = 0;
    const socket = Socket.make({
      reader: Effect.gen(function* () {
        acquisitions++;
        yield* Effect.addFinalizer(() => Effect.sync(() => { finalized++; }));
        if (acquisitions > 1) yield* Effect.never;
        return { pull: Effect.never, upgrade: Socket.SocketUpgradeError.unsupported };
      }),
      writer: Effect.succeed({
        write: item => Effect.sync(() => { if (!Socket.isCloseEvent(item)) hellos++; }),
        writeAll: () => Effect.void,
      }),
    });
    const client = await Effect.runPromise(fromEffectSocket(socket).pipe(Scope.provide(scope)));
    try {
      await vi.waitFor(() => expect(hellos).toBe(1));
      client.reconnect();
      client.reconnect();
      await vi.waitFor(() => expect(acquisitions).toBe(2));
      client.close();
      await vi.waitFor(() => expect(finalized).toBe(2));
      expect(client.status).toBe("closed");
      expect(hellos).toBe(1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("settles a blocked write and all subsequent actions when the socket drops", async () => {
    const scope = Effect.runSync(Scope.make());
    const inbound = Effect.runSync(Queue.unbounded<string, Socket.SocketError>());
    const failed: number[] = [];
    let writing = false;
    const socket = Socket.make({
      reader: Effect.succeed({
        pull: Queue.take(inbound).pipe(Effect.map(item => [item] as const)),
        upgrade: Socket.SocketUpgradeError.unsupported,
      }),
      writer: Effect.succeed({
        write: item => Effect.suspend(() => {
          if (typeof item === "string" && JSON.parse(item).kind === "hello") {
            Queue.offerUnsafe(inbound, JSON.stringify(ready));
            return Effect.void;
          }
          writing = true;
          return Effect.never;
        }),
        writeAll: () => Effect.void,
      }),
    });
    const client = await Effect.runPromise(fromEffectSocket(socket).pipe(Scope.provide(scope)));
    try {
      client.onMessage(msg => failed.push(msg.frame.deltas[0]!.ackClientSeq!));
      await vi.waitFor(() => expect(client.status).toBe("open"));
      for (const clientSeq of [1, 2, 3]) {
        client.send({ type: "action", input: {}, action: "do", clientSeq });
      }
      await vi.waitFor(() => expect(writing).toBe(true));
      await Effect.runPromise(Queue.fail(inbound, new Socket.SocketError({
        reason: new Socket.SocketCloseError({ code: 1000 }),
      })));
      await vi.waitFor(() => expect(failed).toEqual([1, 2, 3]));
      client.close();
      expect(failed).toEqual([1, 2, 3]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("surfaces a failed socket hello instead of staying connecting", async () => {
    const scope = Effect.runSync(Scope.make());
    const client = await Effect.runPromise(fromEffectSocket(Socket.make({
      reader: Effect.succeed({ pull: Effect.never, upgrade: Socket.SocketUpgradeError.unsupported }),
      writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
    }), { codec: { ...createJsonPacketCodec(), encode() { throw Error("hello"); } } })
      .pipe(Scope.provide(scope)));
    try {
      await vi.waitFor(() => expect(client.status).toBe("error"));
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});

describe("Effect RPC streaming deployments", () => {
  it("rejects a send when its target is replaced during asynchronous session resolution", async () => {
    const scope = Effect.runSync(Scope.make());
    let resolutions = 0;
    const gate = Deferred.makeUnsafe<void>();
    const bridge = createUivmRpcServerBridge({
      resolveSession: () => ++resolutions === 2
        ? Deferred.await(gate).pipe(Effect.as(session))
        : session,
    });
    const receive = vi.fn();
    bridge.serverTransport.onMessage(receive);
    try {
      const rpc = await Effect.runPromise(RpcTest.makeClient(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer), Scope.provide(scope),
      ));
      const open = async (resumeToken?: string) => {
        const stream = await Effect.runPromise(rpc["uivm.v2.open"](
          resumeToken ? { resumeToken } : {}, { asQueue: true },
        ).pipe(Scope.provide(scope)));
        const packet = await Effect.runPromise(Queue.take(stream));
        if (packet.kind !== "ready") throw Error("Expected ready");
        return packet.resumeToken;
      };
      const connectionToken = await open();
      const pending = Effect.runPromise(rpc["uivm.v2.send"]({
        connectionToken, message: unsubscribe,
      }).pipe(Effect.flip));
      await vi.waitFor(() => expect(resolutions).toBe(2));
      expect(await open(connectionToken)).toBe(connectionToken);
      Deferred.doneUnsafe(gate, Effect.void);
      await expect(pending).resolves.toMatchObject({ code: "STALE_CONNECTION" });
      expect(receive).not.toHaveBeenCalled();
    } finally {
      Deferred.doneUnsafe(gate, Effect.void);
      bridge.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("uses a single worker with a second slot for sends while open holds its slot", async () => {
    const scope = Effect.runSync(Scope.make());
    const bridge = createUivmRpcServerBridge();
    const receive = vi.fn();
    bridge.serverTransport.onMessage(receive);
    const { port1, port2 } = new MessageChannel();
    const toClient = Effect.runSync(Queue.unbounded<any>());
    const toServer = Effect.runSync(Queue.unbounded<any>());
    port1.on("message", msg => Queue.offerUnsafe(toClient, msg));
    port2.on("message", msg => Queue.offerUnsafe(toServer, msg));
    const serverLayer = RpcServer.layer(UivmRpcGroupV2).pipe(
      Layer.provide(bridge.handlersLayer),
      Layer.provide(RpcServer.layerProtocolWorkerRunner),
      Layer.provide(Layer.succeed(WorkerRunner.WorkerRunnerPlatform, {
        start: () => Effect.succeed({
          sendUnsafe: (_, msg) => port2.postMessage(msg),
          send: (_, msg) => Effect.sync(() => port2.postMessage(msg)),
          run: handler => Effect.forever(Effect.flatMap(Queue.take(toServer), msg =>
            handler(0, msg) ?? Effect.void)).pipe(Effect.orDie),
        }),
      })),
    );
    const clientLayer = RpcClient.layerProtocolWorker({ size: 1, concurrency: 2 }).pipe(
      Layer.provide(Worker.layerSpawner(() => port1)),
      Layer.provide(Layer.succeed(Worker.WorkerPlatform, {
        spawn: () => Effect.succeed({
          send: message => Effect.sync(() => port1.postMessage(message)),
          run: handler => Effect.forever(Effect.flatMap(Queue.take(toClient), handler)),
        }),
      })),
    );
    try {
      await Effect.runPromise(Layer.buildWithScope(serverLayer, scope));
      const ctx = await Effect.runPromise(Layer.buildWithScope(clientLayer, scope));
      const client = await Effect.runPromise(fromEffectRpcProtocol().pipe(
        Effect.provide(ctx), Scope.provide(scope),
      ));
      client.send(subscribe);
      client.onStatusChange!(status => { if (status === "open") client.send(unsubscribe); });
      await vi.waitFor(() => expect(receive.mock.calls.map(([m]) => m.type))
        .toEqual(["subscribe", "unsubscribe"]));
      client.close();
    } finally {
      bridge.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      port1.close();
      port2.close();
    }
  });

  it("receives ready and sends through HTTP with matching streaming NDJSON serialization", async () => {
    const scope = Effect.runSync(Scope.make());
    const bridge = createUivmRpcServerBridge();
    const receive = vi.fn();
    bridge.serverTransport.onMessage(receive);
    try {
      const http = await Effect.runPromise(RpcServer.toHttpEffect(UivmRpcGroupV2).pipe(
        Effect.provide(bridge.handlersLayer),
        Effect.provide(RpcSerialization.layerNdjson),
        Scope.provide(scope),
      ));
      const serve = HttpEffect.toWebHandler(http);
      const fetchLocal: typeof fetch = (url, init) => serve(new Request(url, init));
      const protocol = RpcClient.layerProtocolHttp({ url: "http://local.test/rpc" }).pipe(
        Layer.provide(FetchHttpClient.layer), Layer.provide(RpcSerialization.layerNdjson),
      );
      const ctx = await Effect.runPromise(Layer.buildWithScope(protocol, scope).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetchLocal),
      ));
      const client = await Effect.runPromise(fromEffectRpcProtocol().pipe(
        Effect.provide(ctx), Effect.provideService(FetchHttpClient.Fetch, fetchLocal), Scope.provide(scope),
      ));
      client.send(subscribe);
      await vi.waitFor(() => expect(receive).toHaveBeenCalledWith(subscribe));
      client.close();
    } finally {
      bridge.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
