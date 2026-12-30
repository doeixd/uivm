// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Cause, Option } from "effect";
import {
  AsyncResult,
  IvmAuthError,
  IvmConflictError,
  IvmValidationError,
  clock,
  encodeDeltaFrame,
  type DeltaFrame,
} from "@doeixd/uivm-core";
import {
  createClient,
  createServer,
  defineAction,
  defineView,
  implementAction,
  table,
  type ClientMessage,
  type ServerMessage,
} from "../src/index.js";
import {
  createLatency,
  delayTransport,
  offline,
  pipeTransport,
} from "../src/pipeline-entry.js";
import {
  ClientMessageSchema,
  WirePacketSchema,
  createJsonPacketCodec,
  createNdjsonPacketDecoder,
  createStructuredPacketCodec,
  decodeClientMessage,
  decodeServerMessage,
  isValidClientMessage,
  type PacketCodec,
  type WirePacket,
} from "../src/protocol/index.js";
import {
  createBinaryCodec,
  createBinaryStreamDecoder,
} from "../src/codecs/binary.js";
import {
  createWebSocketTransport,
  type WebSocketCtorLike,
  type WebSocketLike,
} from "../src/transports/websocket.js";
import {
  createWebSocketTransportHandler,
  type ServerWebSocketLike,
} from "../src/transports/websocket-server.js";
import { fromMessagePort } from "../src/transports/message-port.js";
import { createMessagePortTransportHandler } from "../src/transports/message-port-server.js";
import {
  createDurableObjectTransportHandler,
  type DurableObjectAttachment,
  type DurableObjectStateLike,
  type HibernatableWebSocketLike,
} from "../src/cloudflare/durable-object.js";
import { getTransportRouting } from "../src/transport-internal.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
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

interface MockDuplexPair {
  readonly client: MockDuplexSocket;
  readonly server: MockDuplexSocket;
}

class MockDuplexSocket implements WebSocketLike, ServerWebSocketLike {
  readyState = 0; // CONNECTING
  bufferedAmount = 0;
  binaryType = "arraybuffer";
  peer?: MockDuplexSocket;
  readonly sentRaw: Array<string | Uint8Array> = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  /** When true, `close()` won't immediately notify peer (lets tests simulate stale close delivery). */
  deferPeerClose = false;
  private readonly listeners = new Map<string, Set<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: any): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }

  open(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.emit("open", { target: this });
  }

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    if (this.readyState !== 1) {
      throw new Error("MockDuplexSocket is not open");
    }
    const payload: string | Uint8Array =
      typeof data === "string"
        ? data
        : data instanceof Uint8Array
          ? data.slice()
          : data instanceof ArrayBuffer
            ? new Uint8Array(data).slice()
            : new Uint8Array(
                data.buffer,
                data.byteOffset,
                data.byteLength,
              ).slice();
    this.sentRaw.push(payload);
    const peer = this.peer;
    if (!peer || peer.readyState !== 1) return;
    queueMicrotask(() => {
      if (peer.readyState === 1) {
        peer.emit("message", {
          target: peer,
          data: payload instanceof Uint8Array ? payload.buffer.slice(0) : payload,
        });
      }
    });
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
    this.emit("close", { target: this, code, reason });
    if (!this.deferPeerClose && this.peer && this.peer.readyState !== 3) {
      const peer = this.peer;
      queueMicrotask(() => {
        if (peer.readyState !== 3) {
          peer.readyState = 3;
          peer.emit("close", { target: peer, code, reason });
        }
      });
    }
  }
}

function createMockDuplexPair(): MockDuplexPair {
  const client = new MockDuplexSocket();
  const server = new MockDuplexSocket();
  client.peer = server;
  server.peer = client;
  return { client, server };
}

function makeMockWebSocketCtor(
  onConnect: (serverSocket: MockDuplexSocket, url: string) => void,
  options?: { readonly openAsync?: boolean },
): {
  readonly Ctor: WebSocketCtorLike;
  readonly pairs: MockDuplexPair[];
} {
  const pairs: MockDuplexPair[] = [];
  const Ctor = class {
    constructor(url: string) {
      const pair = createMockDuplexPair();
      pairs.push(pair);
      onConnect(pair.server, url);
      const triggerOpen = () => {
        pair.server.open();
        pair.client.open();
      };
      if (options?.openAsync === false) {
        triggerOpen();
      } else {
        queueMicrotask(triggerOpen);
      }
      return pair.client as any;
    }
  } as unknown as WebSocketCtorLike;
  return { Ctor, pairs };
}

// ---------------------------------------------------------------------------
// 1. Protocol Schemas & Codecs (JSON, NDJSON, Structured)
// ---------------------------------------------------------------------------

describe("Protocol schemas & packet codecs", () => {
  const all10ClientMessages: readonly ClientMessage[] = [
    {
      type: "subscribe",
      cutId: "cut-1",
      view: "todos",
      params: { status: ["open", "active"], limit: [10] },
      paramEpoch: 2,
      planFingerprint: "fp-abc",
      priority: "critical",
      clientId: "cli-1",
      window: { requestId: 1, limit: 25 },
    },
    {
      type: "updateParams",
      cutId: "cut-1",
      params: { status: ["done"] },
      paramEpoch: 3,
      limit: 50,
      clientId: "cli-1",
    },
    {
      type: "setLimit",
      cutId: "cut-1",
      limit: 100,
      paramEpoch: 3,
      requestId: 2,
      priority: "user-visible",
      clientId: "cli-1",
    },
    {
      type: "setPriority",
      cutId: "cut-1",
      paramEpoch: 3,
      priority: "background",
      clientId: "cli-1",
    },
    {
      type: "unsubscribe",
      cutId: "cut-1",
      clientId: "cli-1",
    },
    {
      type: "presence",
      room: "doc-42",
      peerId: "peer-1",
      op: "update",
      data: { cursor: { x: 12, y: 34 }, typing: true },
    },
    {
      type: "resync",
      lastWatermark: "9007199254740993",
    },
    {
      type: "mutate",
      clientSeq: 7,
      clientId: "cli-1",
      table: "todos",
      op: "update",
      key: "t1",
      row: { id: "t1", title: "Updated", done: true },
      baseVersion: "v3",
      baseClientSeq: 6,
    },
    {
      type: "mutateBatch",
      clientSeq: 8,
      clientId: "cli-1",
      ops: [
        { table: "todos", op: "insert", key: "t2", row: { id: "t2", title: "Two" } },
        { table: "todos", op: "delete", key: "t1", baseVersion: 4 },
      ],
    },
    {
      type: "action",
      clientSeq: 9,
      clientId: "cli-1",
      action: "archiveCompleted",
      input: { before: "2026-01-01" },
      idempotent: true,
    },
  ];

  const richFrame: DeltaFrame = {
    cutId: "todos",
    watermark: 9007199254740999n, // > Number.MAX_SAFE_INTEGER
    paramEpoch: 4,
    clientId: "cli-1",
    protocolVersion: 1,
    hasMore: true,
    windowReady: { requestId: 1, appliedLimit: 25, hasMore: true },
    capabilities: ["binary", "resume"],
    deltas: [
      {
        path: ["todos", "t1"],
        value: AsyncResult.success({ id: "t1", title: "BigInt & Café 🚀" }),
        weight: 1,
        clock: clock(9007199254740998n, 1),
      },
      {
        path: ["todos", "t2"],
        value: AsyncResult.initial(true),
        weight: 1,
        clock: clock(9007199254740999n, 0),
      },
      {
        path: ["todos", "t3"],
        value: AsyncResult.failure(
          Cause.fail(new IvmAuthError({ message: "Forbidden", table: "todos", key: "t3" })),
          { previousSuccess: Option.none(), waiting: false },
        ),
        weight: -1,
        clock: clock(9007199254740999n, 2),
        ackClientSeq: 7,
      },
    ],
  };

  it("validates and decodes all 10 ClientMessage variants and rejects invalid payloads", () => {
    expect(ClientMessageSchema).toBeDefined();
    expect(WirePacketSchema).toBeDefined();

    for (const msg of all10ClientMessages) {
      expect(isValidClientMessage(msg)).toBe(true);
      expect(decodeClientMessage(msg)).toEqual(msg);
    }

    // Invalid cases
    expect(isValidClientMessage(null)).toBe(false);
    expect(isValidClientMessage({ type: "unknown" })).toBe(false);
    expect(
      isValidClientMessage({ type: "subscribe", cutId: "", view: "v", params: {} }),
    ).toBe(false);
    expect(
      isValidClientMessage({ type: "subscribe", cutId: "c", view: "v", params: { a: "not-array" } }),
    ).toBe(false);
    expect(
      isValidClientMessage({ type: "setLimit", cutId: "c", limit: Number.NaN }),
    ).toBe(false);
    expect(
      isValidClientMessage({ type: "setLimit", cutId: "c", limit: Number.POSITIVE_INFINITY }),
    ).toBe(false);
    expect(
      isValidClientMessage({ type: "setPriority", cutId: "c", priority: "urgent" }),
    ).toBe(false);
    expect(
      isValidClientMessage({ type: "mutate", clientSeq: 1, table: "", op: "insert", key: "k" }),
    ).toBe(false);

    const decodedServer = decodeServerMessage({
      type: "frame",
      frame: encodeDeltaFrame(richFrame),
    });
    expect(decodedServer.frame.watermark).toBe(9007199254740999n);
    expect(AsyncResult.isSuccess(decodedServer.frame.deltas[0]!.value)).toBe(true);
  });

  it("round-trips WirePackets across JSON, NDJSON (fragmented UTF-8), and structured codecs", () => {
    const jsonCodec = createJsonPacketCodec();
    const structuredCodec = createStructuredPacketCodec();

    const packets: readonly WirePacket[] = [
      {
        kind: "hello",
        version: 1,
        resumeToken: "rt_abc",
        cursor: { generation: "g_1", sequence: 42 },
      },
      {
        kind: "ready",
        version: 1,
        resumeToken: "rt_abc",
        resumed: true,
        generation: "g_1",
      },
      ...all10ClientMessages.map((message): WirePacket => ({ kind: "message", message })),
      { kind: "message", sequence: 43, message: { type: "frame", frame: richFrame } },
    ];

    for (const packet of packets) {
      const jsonEncoded = jsonCodec.encode(packet);
      expect(typeof jsonEncoded).toBe("string");
      const jsonDecoded = jsonCodec.decode(jsonEncoded);
      expect(jsonDecoded).toEqual(packet);

      const structuredEncoded = structuredCodec.encode(packet);
      // Structured codec must wire-encode DeltaFrame so BigInt & AsyncResult are plain objects
      if (packet.kind === "message" && packet.message.type === "frame") {
        const wireObj = structuredEncoded as any;
        expect(typeof wireObj.message.frame.watermark).toBe("string");
      }
      const structuredDecoded = structuredCodec.decode(structuredEncoded);
      expect(structuredDecoded).toEqual(packet);
    }

    // NDJSON fragmented UTF-8 stream test (splitting multi-byte "🚀" and "Café" across chunks)
    const enc = new TextEncoder();
    const ndjsonBytes = enc.encode(
      packets.map((p) => `${jsonCodec.encode(p)}\n`).join(""),
    );
    const decoder = createNdjsonPacketDecoder({ maxFrameBytes: 64 * 1024 });
    const received: WirePacket[] = [];
    for (let i = 0; i < ndjsonBytes.byteLength; i += 5) {
      received.push(...decoder.push(ndjsonBytes.subarray(i, i + 5)));
    }
    decoder.end();
    expect(received).toEqual(packets);

    // Incomplete trailing NDJSON line throws on end()
    const badDecoder = createNdjsonPacketDecoder();
    badDecoder.push(enc.encode('{"kind":"hello","version":1'));
    expect(() => badDecoder.end()).toThrow(/Incomplete NDJSON/);

    // Exceeding maxFrameBytes throws immediately
    const tinyDecoder = createNdjsonPacketDecoder({ maxFrameBytes: 16 });
    expect(() =>
      tinyDecoder.push(enc.encode('{"kind":"hello","version":1,"resumeToken":"too-long"}\n')),
    ).toThrow(/maxFrameBytes/);
  });
});

// ---------------------------------------------------------------------------
// 2. First-Party SchemaBinary Codec & Stream Decoder
// ---------------------------------------------------------------------------

describe("First-party SchemaBinary codec & stream decoder", () => {
  it("round-trips BigInt watermarks, AsyncResult.success, typed IvmErrors, and fragmented streams", () => {
    const codec = createBinaryCodec();

    const conflictErr = new IvmConflictError({
      message: "Version mismatch",
      table: "todos",
      key: "t1",
      expectedVersion: 1,
      actualVersion: 2,
      currentRow: { id: "t1", title: "Server wins" },
    });
    const validationErr = new IvmValidationError({
      message: "Invalid title",
      table: "todos",
      key: "t2",
      issues: [{ path: "title", message: "Required" }],
    });

    const packets: readonly WirePacket[] = [
      {
        kind: "hello",
        version: 1,
        resumeToken: "rt_bin_1",
        cursor: { generation: "g_bin", sequence: 12 },
      },
      {
        kind: "ready",
        version: 1,
        resumeToken: "rt_bin_1",
        resumed: true,
        generation: "g_bin",
      },
      {
        kind: "message",
        message: {
          type: "subscribe",
          cutId: "todos",
          view: "listTodos",
          params: { tenantId: ["acme"] },
          priority: "critical",
          window: { requestId: 1, limit: 20 },
        },
      },
      {
        kind: "message",
        sequence: 13,
        message: {
          type: "frame",
          frame: {
            cutId: "todos",
            watermark: 18446744073709551615n,
            deltas: [
              {
                path: ["todos", "t1"],
                value: AsyncResult.success({ id: "t1", title: "Binary works" }),
                weight: 1,
                clock: clock(18446744073709551614n, 3),
              },
              {
                path: ["todos", "t1"],
                value: AsyncResult.failure(Cause.fail(conflictErr), {
                  previousSuccess: Option.some(
                    AsyncResult.success({ id: "t1", title: "Old" }),
                  ),
                  waiting: false,
                }),
                weight: -1,
                clock: clock(18446744073709551615n, 4),
                ackClientSeq: 4,
              },
              {
                path: ["todos", "t2"],
                value: AsyncResult.failure(Cause.fail(validationErr), {
                  previousSuccess: Option.none(),
                  waiting: false,
                }),
                weight: -1,
                clock: clock(18446744073709551615n, 5),
                ackClientSeq: 5,
              },
            ],
          },
        },
      },
    ];

    // Independent buffer ownership check
    const encodedList = packets.map((p) => codec.encode(p));
    for (let i = 0; i < packets.length; i++) {
      expect(encodedList[i]).toBeInstanceOf(Uint8Array);
      const decoded = codec.decode(encodedList[i]!);
      expect(decoded).toEqual(packets[i]);
    }

    // Concatenate all encoded binary frames and stream in tiny 7-byte fragments
    const totalLen = encodedList.reduce((acc, b) => acc + b.byteLength, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const buf of encodedList) {
      combined.set(buf, offset);
      offset += buf.byteLength;
    }

    const streamDecoder = createBinaryStreamDecoder();
    const streamed: WirePacket[] = [];
    for (let i = 0; i < combined.byteLength; i += 7) {
      streamed.push(...streamDecoder.push(combined.subarray(i, i + 7)));
    }
    streamDecoder.end();
    expect(streamed).toEqual(packets);

    // Check BigInt & AsyncResult / tagged error fidelity explicitly
    const framePacket = streamed[3]!;
    expect(framePacket.kind).toBe("message");
    if (framePacket.kind === "message" && framePacket.message.type === "frame") {
      expect(framePacket.message.frame.watermark).toBe(18446744073709551615n);
      const d0 = framePacket.message.frame.deltas[0]!;
      expect(AsyncResult.isSuccess(d0.value)).toBe(true);
      const d1 = framePacket.message.frame.deltas[1]!;
      expect(AsyncResult.isFailure(d1.value)).toBe(true);
      if (AsyncResult.isFailure(d1.value)) {
        expect(Option.isSome(d1.value.previousSuccess)).toBe(true);
      }
    }

    // Truncated stream fails on end()
    const truncatedDecoder = createBinaryStreamDecoder();
    truncatedDecoder.push(encodedList[3]!.subarray(0, 10));
    expect(() => truncatedDecoder.end()).toThrow();

    // maxFrameSize enforcement
    const cappedCodec = createBinaryCodec({ maxFrameSize: 16 });
    expect(() => cappedCodec.encode(packets[3]!)).toThrow(/maxFrameSize/);
  });
});

// ---------------------------------------------------------------------------
// 3. Native WebSocket Client + Server (JSON & SchemaBinary)
// ---------------------------------------------------------------------------

describe("Native WebSocket transport (JSON & SchemaBinary)", () => {
  interface Todo {
    id: string;
    tenantId: string;
    title: string;
    done: boolean;
  }

  interface AuthSession {
    tenantId: string;
    userId: string;
  }

  const makeTodoServer = (
    handlerTransport: ReturnType<typeof createWebSocketTransportHandler<AuthSession>>["serverTransport"],
  ) => {
    const todos = table<Todo>("todos", {
      key: "id",
      scope: ({ session }) => {
        const s = session as AuthSession | undefined;
        return (row) => !s || row.tenantId === s.tenantId;
      },
    });
    const todosView = defineView({
      name: "todos",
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
    const pingAction = defineAction<{ msg: string }, { echoed: string }>("ping");
    const server = createServer({
      transport: handlerTransport,
      views: [todosView],
      tables: [todos],
      actions: [
        implementAction(pingAction, async ({ input }) => ({
          echoed: `ok:${input.msg}`,
        })),
      ],
      initialData: {
        todos: [
          { id: "a1", tenantId: "tenant-A", title: "Alpha 1", done: false },
          { id: "b1", tenantId: "tenant-B", title: "Beta 1", done: false },
        ],
      },
    });
    return { todos, todosView, pingAction, server };
  };

  for (const [label, makeCodec] of [
    ["JSON", () => createJsonPacketCodec() as PacketCodec<any>],
    ["SchemaBinary", () => createBinaryCodec() as PacketCodec<any>],
  ] as const) {
    it(`isolates identical cutIds & sessions across 2 clients using ${label} codec`, async () => {
      const codec = makeCodec();
      const handler = createWebSocketTransportHandler<AuthSession>({ codec });
      const { todos, todosView, server } = makeTodoServer(handler.serverTransport);

      const wsA = makeMockWebSocketCtor((srv) => {
        handler.accept(srv, {
          session: { tenantId: "tenant-A", userId: "u-a" },
          sessionKey: "user:a",
        });
      });
      const wsB = makeMockWebSocketCtor((srv) => {
        handler.accept(srv, {
          session: { tenantId: "tenant-B", userId: "u-b" },
          sessionKey: "user:b",
        });
      });

      const transportA = createWebSocketTransport({
        url: "ws://local/a",
        codec,
        webSocketCtor: wsA.Ctor,
      });
      const transportB = createWebSocketTransport({
        url: "ws://local/b",
        codec,
        webSocketCtor: wsB.Ctor,
      });

      const clientA = createClient({ transport: transportA, views: [todosView], clientId: "client-A" });
      const clientB = createClient({ transport: transportB, views: [todosView], clientId: "client-B" });

      // Both clients mount the same view with identical default cutId!
      const mountA = clientA.mount(todosView);
      const mountB = clientB.mount(todosView);

      await waitFor(
        () => mountA.rows.keys().length === 1 && mountB.rows.keys().length === 1,
      );

      expect(mountA.rows.keys()).toEqual(["a1"]);
      expect(mountB.rows.keys()).toEqual(["b1"]);

      // Server mutation for tenant-A only reaches client A, never leaks to client B
      server.insert(todos, {
        id: "a2",
        tenantId: "tenant-A",
        title: "Alpha 2",
        done: false,
      });
      await waitFor(() => mountA.rows.keys().length === 2);
      expect(mountA.rows.keys()).toEqual(["a1", "a2"]);
      expect(mountB.rows.keys()).toEqual(["b1"]);

      // Verify binary codec actually sent Uint8Array frames over the wire
      if (label === "SchemaBinary") {
        expect(wsA.pairs[0]!.client.sentRaw[0]).toBeInstanceOf(Uint8Array);
        expect(wsA.pairs[0]!.server.sentRaw[0]).toBeInstanceOf(Uint8Array);
      }

      mountA.dispose();
      mountB.dispose();
      clientA.dispose();
      clientB.dispose();
      transportA.close();
      transportB.close();
      server.close();
      handler.close();
    });
  }

  it("enforces sessionKey binding on resumeToken (prevents cross-session hijack)", async () => {
    const codec = createJsonPacketCodec();
    const handler = createWebSocketTransportHandler<AuthSession>({
      codec,
      reconnectLeaseMs: 5_000,
    });
    const { todos, server } = makeTodoServer(handler.serverTransport);

    // Connect legitimate User A
    const pairA = createMockDuplexPair();
    handler.accept(pairA.server, {
      session: { tenantId: "tenant-A", userId: "u-a" },
      sessionKey: "user:a",
    });
    pairA.server.open();
    pairA.client.open();

    const receivedA: WirePacket[] = [];
    pairA.client.addEventListener("message", (ev) => {
      receivedA.push(codec.decode(ev.data as string));
    });
    pairA.client.send(codec.encode({ kind: "hello", version: 1 }));
    await waitFor(() => receivedA.length >= 1);

    const readyA = receivedA[0]!;
    expect(readyA.kind).toBe("ready");
    if (readyA.kind !== "ready") throw new Error("expected ready");
    const tokenA = readyA.resumeToken;

    // Subscribe User A
    pairA.client.send(
      codec.encode({
        kind: "message",
        message: { type: "subscribe", cutId: "c1", view: "todos", params: {} },
      }),
    );
    await waitFor(() => receivedA.length >= 2);

    // Attacker (authenticated as user:b) tries to steal User A's resumeToken!
    const pairB = createMockDuplexPair();
    handler.accept(pairB.server, {
      session: { tenantId: "tenant-B", userId: "u-b" },
      sessionKey: "user:b",
    });
    pairB.server.open();
    pairB.client.open();

    const receivedB: WirePacket[] = [];
    pairB.client.addEventListener("message", (ev) => {
      receivedB.push(codec.decode(ev.data as string));
    });
    pairB.client.send(
      codec.encode({
        kind: "hello",
        version: 1,
        resumeToken: tokenA,
        cursor: { generation: readyA.generation, sequence: 1 },
      }),
    );
    await waitFor(() => receivedB.length >= 2);

    const readyB = receivedB[0]!;
    expect(readyB.kind).toBe("ready");
    if (readyB.kind === "ready") {
      expect(readyB.resumed).toBe(false);
      expect(readyB.resumeToken).not.toBe(tokenA);
    }
    const resyncB = receivedB[1]!;
    expect(resyncB.kind).toBe("message");
    if (resyncB.kind === "message" && resyncB.message.type === "frame") {
      expect(resyncB.message.frame.cutId).toBe("@resync");
    }

    // User A's socket MUST still be open and still receive tenant-A updates!
    expect(pairA.client.readyState).toBe(1);
    server.insert(todos, {
      id: "a3",
      tenantId: "tenant-A",
      title: "Still alive",
      done: false,
    });
    await waitFor(() => receivedA.length >= 3);
    expect(receivedB.length).toBe(2); // Attacker received nothing from User A

    server.close();
    handler.close();
  });

  it("supports warm lease replay without @resync AND emits @resync on history gap", async () => {
    const codec = createBinaryCodec();
    const handler = createWebSocketTransportHandler<AuthSession>({
      codec,
      reconnectLeaseMs: 2_000,
      historySize: 2,
    });
    const { todos, todosView, server } = makeTodoServer(handler.serverTransport);

    const ws = makeMockWebSocketCtor((srv) => {
      handler.accept(srv, {
        session: { tenantId: "tenant-A", userId: "u-a" },
        sessionKey: "user:a",
      });
    });

    const transport = createWebSocketTransport({
      url: "ws://local/resume",
      codec,
      autoReconnect: false,
      webSocketCtor: ws.Ctor,
    });

    const observedCutIds: string[] = [];
    transport.onMessage((msg: ServerMessage) => {
      observedCutIds.push(msg.frame.cutId);
    });

    const client = createClient({ transport, views: [todosView], clientId: "c-resume" });
    const mount = client.mount(todosView);
    await waitFor(() => mount.rows.keys().length === 1);

    // 1) Warm lease disconnect -> 1 missed update (within historySize=2) -> reconnect -> gap-free replay, NO @resync!
    ws.pairs[0]!.server.close(1006, "network blip");
    await waitFor(() => transport.status === "closed");

    server.insert(todos, {
      id: "a2",
      tenantId: "tenant-A",
      title: "Missed 1",
      done: false,
    });
    await wait(15);

    transport.reconnect();
    await waitFor(() => mount.rows.keys().length === 2);
    expect(observedCutIds).not.toContain("@resync");
    expect(mount.rows.keys()).toEqual(["a1", "a2"]);

    // 2) History gap -> disconnect, emit 4 updates (> historySize=2) -> reconnect -> @resync & clean recovery!
    ws.pairs[1]!.server.close(1006, "longer blip");
    await waitFor(() => transport.status === "closed");

    for (let i = 3; i <= 6; i++) {
      server.insert(todos, {
        id: `a${i}`,
        tenantId: "tenant-A",
        title: `Gap ${i}`,
        done: false,
      });
      await wait(5);
    }

    transport.reconnect();
    await waitFor(() => mount.rows.keys().length === 6);
    expect(observedCutIds).toContain("@resync");
    expect(mount.rows.keys()).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);

    mount.dispose();
    client.dispose();
    transport.close();
    server.close();
    handler.close();
  });

  it("guards against stale socket close events after a replacement socket resumes", async () => {
    const codec = createJsonPacketCodec();
    const handler = createWebSocketTransportHandler<AuthSession>({
      codec,
      reconnectLeaseMs: 5_000,
    });
    const { todos, server } = makeTodoServer(handler.serverTransport);

    const closedConnIds: string[] = [];
    getTransportRouting(handler.serverTransport)!.onConnectionClose((id) => {
      closedConnIds.push(id);
    });

    // Socket 1 connects & subscribes
    const pair1 = createMockDuplexPair();
    pair1.server.deferPeerClose = true;
    handler.accept(pair1.server, {
      session: { tenantId: "tenant-A", userId: "u-a" },
      sessionKey: "user:a",
    });
    pair1.server.open();
    pair1.client.open();

    const rx1: WirePacket[] = [];
    pair1.client.addEventListener("message", (ev) => rx1.push(codec.decode(ev.data as string)));
    pair1.client.send(codec.encode({ kind: "hello", version: 1 }));
    await waitFor(() => rx1.length >= 1);
    const ready1 = rx1[0]!;
    if (ready1.kind !== "ready") throw new Error("expected ready");

    pair1.client.send(
      codec.encode({
        kind: "message",
        message: { type: "subscribe", cutId: "todos", view: "todos", params: {} },
      }),
    );
    await waitFor(() => rx1.length >= 2);

    // Socket 2 resumes BEFORE Socket 1's close event fires!
    const pair2 = createMockDuplexPair();
    handler.accept(pair2.server, {
      session: { tenantId: "tenant-A", userId: "u-a" },
      sessionKey: "user:a",
    });
    pair2.server.open();
    pair2.client.open();

    const rx2: WirePacket[] = [];
    pair2.client.addEventListener("message", (ev) => rx2.push(codec.decode(ev.data as string)));
    pair2.client.send(
      codec.encode({
        kind: "hello",
        version: 1,
        resumeToken: ready1.resumeToken,
        cursor: { generation: ready1.generation, sequence: 1 },
      }),
    );
    await waitFor(() => rx2.length >= 1);
    expect(rx2[0]).toMatchObject({ kind: "ready", resumed: true });

    // Now fire a late/stale close event on Socket 1!
    pair1.server.emit("close", { target: pair1.server, code: 1006 });
    await wait(15);

    // Must NOT close the connection or disrupt Socket 2!
    expect(closedConnIds).toEqual([]);
    expect(pair2.client.readyState).toBe(1);

    server.insert(todos, {
      id: "a9",
      tenantId: "tenant-A",
      title: "After stale close",
      done: false,
    });
    await waitFor(() => rx2.length >= 2);
    expect(rx2[1]).toMatchObject({
      kind: "message",
      sequence: 2,
      message: { type: "frame", frame: { cutId: "todos" } },
    });

    server.close();
    handler.close();
  });

  it("isolates slow-peer overflow without disconnecting healthy peers or the server", async () => {
    const codec = createJsonPacketCodec();
    const handler = createWebSocketTransportHandler<AuthSession>({
      codec,
      maxBufferedBytes: 4096,
    });
    const { todos, todosView, server } = makeTodoServer(handler.serverTransport);

    const wsSlow = makeMockWebSocketCtor((srv) => {
      handler.accept(srv, {
        session: { tenantId: "tenant-A", userId: "slow" },
        sessionKey: "user:slow",
      });
    });
    const wsFast = makeMockWebSocketCtor((srv) => {
      handler.accept(srv, {
        session: { tenantId: "tenant-A", userId: "fast" },
        sessionKey: "user:fast",
      });
    });

    const slowTransport = createWebSocketTransport({
      url: "ws://local/slow",
      codec,
      autoReconnect: false,
      webSocketCtor: wsSlow.Ctor,
    });
    const fastTransport = createWebSocketTransport({
      url: "ws://local/fast",
      codec,
      autoReconnect: false,
      webSocketCtor: wsFast.Ctor,
    });

    const slowClient = createClient({ transport: slowTransport, views: [todosView], clientId: "slow" });
    const fastClient = createClient({ transport: fastTransport, views: [todosView], clientId: "fast" });

    const slowMount = slowClient.mount(todosView);
    const fastMount = fastClient.mount(todosView);
    await waitFor(() => slowMount.rows.keys().length === 1 && fastMount.rows.keys().length === 1);

    // Simulate slow consumer backpressure on ONLY the slow peer's server socket
    wsSlow.pairs[0]!.server.bufferedAmount = 10_000;

    server.insert(todos, {
      id: "a2",
      tenantId: "tenant-A",
      title: "Live update",
      done: false,
    });

    await waitFor(() => slowTransport.status === "closed" && fastMount.rows.keys().length === 2);
    expect(wsSlow.pairs[0]!.server.readyState).toBe(3);
    expect(fastTransport.status).toBe("open");
    expect(fastMount.rows.keys()).toEqual(["a1", "a2"]);
    expect(handler.serverTransport.status).toBe("open");

    slowMount.dispose();
    fastMount.dispose();
    slowClient.dispose();
    fastClient.dispose();
    slowTransport.close();
    fastTransport.close();
    server.close();
    handler.close();
  });

  it("composes cleanly with pipeTransport + delayTransport + offline({ resubscribeOnReconnect: false })", async () => {
    const codec = createBinaryCodec();
    const handler = createWebSocketTransportHandler<AuthSession>({
      codec,
      reconnectLeaseMs: 5_000,
    });
    const { todos, todosView, server } = makeTodoServer(handler.serverTransport);
    const ws = makeMockWebSocketCtor((srv) => {
      handler.accept(srv, {
        session: { tenantId: "tenant-A", userId: "u-a" },
        sessionKey: "user:a",
      });
    });

    const latency = createLatency({ defaultDelayMs: 15 });
    const piped = pipeTransport(
      createWebSocketTransport({
        url: "ws://local/piped",
        codec,
        autoReconnect: false,
        webSocketCtor: ws.Ctor,
      }),
      delayTransport(latency),
      offline({ resubscribeOnReconnect: false }),
    );

    const client = createClient({ transport: piped, views: [todosView], clientId: "piped-client" });
    await waitFor(() => piped.status === "open");
    const mount = client.mount(todosView);
    await waitFor(() => mount.rows.keys().length === 1);

    // Go offline via delayTransport.setConnected(false) and enqueue a mutation
    piped.setConnected(false);
    expect(piped.status).toBe("reconnecting");

    const tx = client.tx.insert(todos, {
      id: "a-off",
      tenantId: "tenant-A",
      title: "Queued Offline",
      done: false,
    });
    await wait(25);
    expect(piped.queuedCount()).toBeGreaterThanOrEqual(1);

    // Come back online -> queued mutation flushes through delayTransport -> WebSocket -> server
    piped.setConnected(true);
    await tx.when("settled");
    await waitFor(() => mount.rows.keys().includes("a-off"));
    expect(mount.rows.keys()).toEqual(["a-off", "a1"]);

    mount.dispose();
    client.dispose();
    piped.close();
    server.close();
    handler.close();
  });
});

// ---------------------------------------------------------------------------
// 4. MessagePort / SharedWorker Multi-Tab Hub (Node MessageChannel)
// ---------------------------------------------------------------------------

describe("MessagePort / SharedWorker multi-tab hub", () => {
  it("syncs 2 tabs live over Node MessageChannel and cleans up cleanly on tab close", async () => {
    interface Note {
      id: string;
      text: string;
    }
    const notes = table<Note>("notes", { key: "id" });
    const notesView = defineView({
      name: "notes",
      tables: { notes },
      query: (q, t) =>
        q
          .from({ notes: t.notes })
          .select(({ notes: n }) => ({ id: n.id, text: n.text }))
          .orderBy(({ notes: n }) => n.id),
    });

    const hubHandler = createMessagePortTransportHandler<{ tab: string }>();
    const server = createServer({
      transport: hubHandler.serverTransport,
      views: [notesView],
      tables: [notes],
      initialData: {
        notes: [{ id: "n1", text: "Shared note" }],
      },
    });

    const closedConns: string[] = [];
    getTransportRouting(hubHandler.serverTransport)!.onConnectionClose((connId) => {
      closedConns.push(connId);
    });

    const ch1 = new MessageChannel();
    const ch2 = new MessageChannel();

    hubHandler.accept(ch1.port2, { session: { tab: "tab-1" }, sessionKey: "tab:1" });
    hubHandler.accept(ch2.port2, { session: { tab: "tab-2" }, sessionKey: "tab:2" });

    const t1 = fromMessagePort(ch1.port1);
    const t2 = fromMessagePort(ch2.port1);

    const client1 = createClient({ transport: t1, views: [notesView], clientId: "tab-1" });
    const client2 = createClient({ transport: t2, views: [notesView], clientId: "tab-2" });

    const m1 = client1.mount(notesView);
    const m2 = client2.mount(notesView);

    await waitFor(() => m1.rows.keys().length === 1 && m2.rows.keys().length === 1);
    expect(m1.rows.values?.()[0]?.text).toBe("Shared note");
    expect(m2.rows.values?.()[0]?.text).toBe("Shared note");

    // Tab 1 mutates -> Tab 2 updates live!
    const tx1 = client1.tx.insert(notes, { id: "n2", text: "From Tab 1" });
    await tx1.when("settled");

    await waitFor(() => m2.rows.keys().length === 2);
    expect(m2.rows.values?.().map((r) => r.text)).toEqual(["Shared note", "From Tab 1"]);

    // Tab 1 closes -> explicit disconnect notification cleans up Tab 1 on the SharedWorker hub
    m1.dispose();
    client1.dispose();
    t1.close();
    await waitFor(() => closedConns.length === 1);
    expect(t1.status).toBe("closed");

    // Tab 2 keeps syncing unaffected
    const tx2 = client2.tx.update(notes, "n1", (r) => ({ ...r, text: "Edited by Tab 2" }));
    await tx2.when("settled");
    await waitFor(() => m2.rows.value?.("n1")?.text === "Edited by Tab 2");

    m2.dispose();
    client2.dispose();
    t2.close();
    server.close();
    hubHandler.close();
  });
});

// ---------------------------------------------------------------------------
// 5. Cloudflare Durable Object Hibernatable WebSocket Adapter
// ---------------------------------------------------------------------------

describe("Cloudflare Durable Object Hibernatable WebSocket adapter", () => {
  class MockHibernatableSocket implements HibernatableWebSocketLike {
    readyState = 1;
    bufferedAmount = 0;
    private attachment: unknown;
    readonly outbound: Array<string | Uint8Array> = [];
    onOutbound?: (payload: string | Uint8Array) => void;
    closed = false;

    serializeAttachment(value: unknown): void {
      // Simulate Cloudflare DO structured-clone serialization across hibernation
      this.attachment = JSON.parse(JSON.stringify(value));
    }

    deserializeAttachment(): unknown {
      return this.attachment === undefined
        ? undefined
        : JSON.parse(JSON.stringify(this.attachment));
    }

    send(data: string | ArrayBuffer | ArrayBufferView): void {
      const payload: string | Uint8Array =
        typeof data === "string"
          ? data
          : data instanceof Uint8Array
            ? data.slice()
            : data instanceof ArrayBuffer
              ? new Uint8Array(data).slice()
              : new Uint8Array(
                  data.buffer,
                  data.byteOffset,
                  data.byteLength,
                ).slice();
      this.outbound.push(payload);
      this.onOutbound?.(payload);
    }

    close(): void {
      this.closed = true;
      this.readyState = 3;
    }
  }

  it("persists attachment on accept and cleanly emits @resync + recovers on cold wake after hibernation", async () => {
    interface Item {
      id: string;
      owner: string;
      label: string;
    }
    interface DoSession {
      owner: string;
    }

    const items = table<Item>("items", {
      key: "id",
      scope: ({ session }) => {
        const s = session as DoSession | undefined;
        return (row) => !s || row.owner === s.owner;
      },
    });
    const itemsView = defineView({
      name: "items",
      tables: { items },
      query: (q, t) =>
        q
          .from({ items: t.items })
          .select(({ items: it }) => ({
            id: it.id,
            owner: it.owner,
            label: it.label,
          }))
          .orderBy(({ items: it }) => it.id),
    });

    const acceptedSockets: HibernatableWebSocketLike[] = [];
    const doState: DurableObjectStateLike = {
      acceptWebSocket(ws) {
        acceptedSockets.push(ws);
      },
      getWebSockets() {
        return acceptedSockets;
      },
    };

    const codec = createJsonPacketCodec();

    // Active handler pointer swapped when simulating DO hibernation wake-up
    let activeDoHandler: ReturnType<typeof createDurableObjectTransportHandler<DoSession>>;

    const doSocket = new MockHibernatableSocket();
    const clientSocket = new MockDuplexSocket();
    doSocket.onOutbound = (payload) => {
      queueMicrotask(() => {
        if (clientSocket.readyState === 1) {
          clientSocket.emit("message", { target: clientSocket, data: payload });
        }
      });
    };
    clientSocket.send = (data) => {
      const payload = typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer);
      queueMicrotask(() => {
        void activeDoHandler.webSocketMessage(doSocket, payload);
      });
    };

    // --- Phase 1: Isolate #1 (before hibernation) ---
    const server1 = createServer({
      views: [itemsView],
      tables: [items],
      initialData: {
        items: [
          { id: "i1", owner: "alice", label: "Before sleep" },
          { id: "i-other", owner: "bob", label: "Bob private" },
        ],
      },
    });
    const doHandler1 = createDurableObjectTransportHandler<DoSession>({
      state: doState,
      server: server1,
      codec,
      restoreSession: (att) => ({ owner: att.sessionKey.replace(/^owner:/, "") }),
    });
    activeDoHandler = doHandler1;

    doHandler1.accept(doSocket, {
      session: { owner: "alice" },
      sessionKey: "owner:alice",
    });
    expect(acceptedSockets).toContain(doSocket);

    const observedFrames: string[] = [];
    const Ctor = class {
      constructor() {
        queueMicrotask(() => clientSocket.open());
        return clientSocket as any;
      }
    } as unknown as WebSocketCtorLike;

    const clientTransport = createWebSocketTransport({
      url: "wss://do.example/room/1",
      codec,
      webSocketCtor: Ctor,
    });
    clientTransport.onMessage((msg: ServerMessage) => {
      observedFrames.push(msg.frame.cutId);
    });

    const client = createClient({ transport: clientTransport, views: [itemsView], clientId: "alice-tab" });
    const mount = client.mount(itemsView);

    await waitFor(() => mount.rows.keys().length === 1);
    expect(mount.rows.values?.().map((r) => r.label)).toEqual(["Before sleep"]);

    const savedAttachment = doSocket.deserializeAttachment() as DurableObjectAttachment;
    expect(savedAttachment.sessionKey).toBe("owner:alice");
    expect(savedAttachment.generation).toBe(doHandler1.generation);
    expect(savedAttachment.connId.length).toBeGreaterThan(0);
    expect(savedAttachment.resumeToken.length).toBeGreaterThan(0);

    // --- Phase 2: Hibernate! Isolate #1 disappears, Isolate #2 boots with fresh state ---
    const restoredAttachments: DurableObjectAttachment[] = [];
    const server2 = createServer({
      views: [itemsView],
      tables: [items],
      initialData: {
        items: [
          { id: "i1", owner: "alice", label: "Before sleep" },
          { id: "i2", owner: "alice", label: "Added while hibernated" },
          { id: "i-other", owner: "bob", label: "Bob private" },
        ],
      },
    });
    const doHandler2 = createDurableObjectTransportHandler<DoSession>({
      state: doState,
      server: server2,
      codec,
      restoreSession: async (att) => {
        restoredAttachments.push(att);
        return { owner: att.sessionKey.replace(/^owner:/, "") };
      },
    });
    expect(doHandler2.generation).not.toBe(doHandler1.generation);
    activeDoHandler = doHandler2;

    // Client sends a mutation on the SAME still-open WebSocket -> wakes Isolate #2!
    const tx = client.tx.insert(items, {
      id: "i3",
      owner: "alice",
      label: "Wake mutation",
    });
    await tx.when("settled");

    await waitFor(() => mount.rows.keys().length === 3);

    expect(restoredAttachments).toHaveLength(1);
    expect(restoredAttachments[0]!.sessionKey).toBe("owner:alice");
    expect(observedFrames).toContain("@resync");
    expect(mount.rows.values?.().map((r) => r.label)).toEqual([
      "Before sleep",
      "Added while hibernated",
      "Wake mutation",
    ]);

    // Attachment generation was updated to Isolate #2's generation
    const updatedAttachment = doSocket.deserializeAttachment() as DurableObjectAttachment;
    expect(updatedAttachment.generation).toBe(doHandler2.generation);

    // Close cleanup works cleanly
    doHandler2.webSocketClose(doSocket, 1000, "done");
    mount.dispose();
    client.dispose();
    clientTransport.close();
    server1.close();
    server2.close();
    doHandler2.close();
  });
});
