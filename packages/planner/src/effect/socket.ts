/**
 * Effect v4 `Socket` and `SocketServer` transport adapters for `@doeixd/uivm`.
 *
 * Supports `"message"` (WebSocket / message-framed sockets), `"ndjson"` (streaming
 * UTF-8 newline-delimited JSON over TCP/Unix/WebTransport), and `"binary"`
 * (streaming `SchemaBinary` over chunked byte transports).
 */
import { Cause, Deferred, Effect, Exit, Queue, Scope, Stream } from "effect";
import { Socket, type SocketServer } from "effect/socket";
import type {
  ClientMessage,
  ServerMessage,
  Transport,
  TransportStatus,
} from "../transport.js";
import { PendingWrites, reconnectLoop } from "./lifecycle.js";
import { createPostFailureFrame } from "../transport-internal.js";
import {
  createJsonPacketCodec,
  createNdjsonPacketDecoder,
  type PacketCodec,
  type PacketDecoder,
} from "../protocol/codec.js";
import {
  isClientPacket,
  isServerMessagePacket,
  isServerReadyPacket,
  type AcceptedConnection,
  type ClientHelloPacket,
  type ConnectionOptions,
  type ManagedTransport,
  type ResumeCursor,
  type ServerPacket,
  type WirePacket,
} from "../protocol/envelope.js";
import {
  binaryStreamLimit,
  createBinaryCodec,
  createBinaryStreamDecoder,
} from "../codecs/binary.js";
import {
  createConnectionHub,
  type ConnectionPeer,
} from "../transports/internal/connection-hub.js";

export type EffectSocketFraming = "message" | "ndjson" | "binary";

export interface EffectSocketTransportOptions {
  /** Wire framing mode. Defaults to `"message"`. */
  readonly framing?: EffectSocketFraming;
  /** Wire packet codec (defaults to JSON for `"message"`/`"ndjson"`, `createBinaryCodec()` required for `"binary"` when supplied). */
  readonly codec?: PacketCodec<any>;
  /** Maximum single frame byte length. */
  readonly maxFrameSize?: number;
  /** Maximum bounded outbound queue capacity. Defaults to `256`. */
  readonly maxQueueSize?: number;
  /** Optional error callback for socket, decode, send, or protocol errors. */
  readonly onError?: (err: unknown) => void;
}

export interface EffectSocketServerOptions<S = unknown> extends ConnectionOptions {
  /** Authenticate an accepted `Socket` and return its typed session + `sessionKey`. */
  readonly authenticate: (
    socket: Socket.Socket,
  ) => Effect.Effect<AcceptedConnection<S>, unknown> | AcceptedConnection<S>;
  /** Wire framing mode. Defaults to `"message"`. */
  readonly framing?: EffectSocketFraming;
  /** Wire packet codec (defaults to JSON for `"message"`/`"ndjson"`, `createBinaryCodec()` required for `"binary"` when supplied). */
  readonly codec?: PacketCodec<any>;
  /** Maximum single frame byte length (falls back to `maxFrameBytes`). */
  readonly maxFrameSize?: number;
  /** Optional error callback for auth, socket, decode, send, or protocol errors. */
  readonly onError?: (err: unknown) => void;
}

export interface EffectSocketServerHandle {
  /** Pass to `createServer({ transport: handle.serverTransport, ... })` or `server.attachTransport(...)`. */
  readonly serverTransport: Transport;
  /** Long-running server loop handing each accepted `Socket` to the hub. */
  readonly run: Effect.Effect<never, SocketServer.SocketServerError>;
  /** Close all active connections, cancel lease timers, and shut down the hub. */
  readonly close: () => void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const maxWm = (cur: bigint | undefined, next: bigint): bigint =>
  cur === undefined || next > cur ? next : cur;

const byteLengthOf = (data: string | Uint8Array): number =>
  typeof data === "string" ? textEncoder.encode(data).byteLength : data.byteLength;

const resolveCodec = (
  framing: EffectSocketFraming,
  codec: PacketCodec<any> | undefined,
  maxFrameSize: number | undefined,
): PacketCodec<any> => {
  if (codec) {
    if (framing === "binary") binaryStreamLimit(codec, maxFrameSize);
    return codec;
  }
  if (framing === "binary") {
    return createBinaryCodec(
      maxFrameSize !== undefined ? { maxFrameSize } : undefined,
    );
  }
  return createJsonPacketCodec();
};

const encodeFramedPacket = (
  packet: WirePacket,
  framing: EffectSocketFraming,
  codec: PacketCodec<any>,
  maxFrameSize: number | undefined,
): string | Uint8Array => {
  const encoded = codec.encode(packet);

  if (framing === "ndjson") {
    let bytes: Uint8Array;
    if (typeof encoded === "string") {
      bytes = textEncoder.encode(`${encoded}\n`);
    } else {
      bytes = new Uint8Array(encoded.byteLength + 1);
      bytes.set(encoded, 0);
      bytes[encoded.byteLength] = 0x0a;
    }
    if (maxFrameSize !== undefined && bytes.byteLength > maxFrameSize) {
      throw new RangeError(
        `NDJSON frame exceeds maxFrameSize (${bytes.byteLength} > ${maxFrameSize})`,
      );
    }
    return bytes;
  }

  if (framing === "binary") {
    const bytes =
      encoded instanceof Uint8Array ? encoded : textEncoder.encode(encoded);
    if (maxFrameSize !== undefined && bytes.byteLength > maxFrameSize) {
      throw new RangeError(
        `Binary frame exceeds maxFrameSize (${bytes.byteLength} > ${maxFrameSize})`,
      );
    }
    return bytes;
  }

  if (maxFrameSize !== undefined && byteLengthOf(encoded) > maxFrameSize) {
    throw new RangeError(
      `Message frame exceeds maxFrameSize (${byteLengthOf(encoded)} > ${maxFrameSize})`,
    );
  }
  return encoded;
};

interface InboundChunkDecoder {
  push(chunk: string | Uint8Array): readonly WirePacket[];
  end(): void;
}

const createInboundDecoder = (
  framing: EffectSocketFraming,
  codec: PacketCodec<any>,
  maxFrameSize: number | undefined,
): InboundChunkDecoder => {
  if (framing === "ndjson") {
    const decoder: PacketDecoder = createNdjsonPacketDecoder({
      codec: codec as PacketCodec<string>,
      ...(maxFrameSize !== undefined ? { maxFrameBytes: maxFrameSize } : {}),
    });
    return {
      push(chunk) {
        const bytes =
          chunk instanceof Uint8Array ? chunk : textEncoder.encode(chunk);
        return decoder.push(bytes);
      },
      end() {
        decoder.end();
      },
    };
  }

  if (framing === "binary") {
    const decoder: PacketDecoder = createBinaryStreamDecoder({
      maxFrameSize: binaryStreamLimit(codec, maxFrameSize),
    });
    return {
      push(chunk) {
        const bytes =
          chunk instanceof Uint8Array ? chunk : textEncoder.encode(chunk);
        return decoder.push(bytes);
      },
      end() {
        decoder.end();
      },
    };
  }

  return {
    push(chunk) {
      if (maxFrameSize !== undefined && byteLengthOf(chunk) > maxFrameSize) {
        throw new RangeError(
          `Message frame exceeds maxFrameSize (${byteLengthOf(chunk)} > ${maxFrameSize})`,
        );
      }
      if (chunk instanceof Uint8Array && codec.name === "json") {
        return [codec.decode(textDecoder.decode(chunk))];
      }
      if (typeof chunk === "string" && codec.name === "schema-binary") {
        return [codec.decode(textEncoder.encode(chunk))];
      }
      return [codec.decode(chunk)];
    },
    end() {
      /* no-op for message-framed sockets */
    },
  };
};

/**
 * Adapts an Effect v4 `Socket.Socket` into a scoped `@doeixd/uivm` `ManagedTransport`.
 *
 * Acquires `socket.reader` and `socket.writer` inside the current `Scope`, runs
 * a dedicated inbound reader fiber and single ordered outbound writer fiber
 * draining a bounded `Queue`, performs the `hello`/`ready` resume handshake,
 * and interrupts sibling fibers cleanly on disconnect or scope finalization.
 */
export function fromEffectSocket(
  socket: Socket.Socket,
  options: EffectSocketTransportOptions = {},
): Effect.Effect<ManagedTransport, Socket.SocketError, Scope.Scope> {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope;
    const framing: EffectSocketFraming = options.framing ?? "message";
    const maxFrameSize =
      options.maxFrameSize !== undefined
        ? Math.max(1, options.maxFrameSize)
        : undefined;
    const maxQueueSize = Math.max(1, options.maxQueueSize ?? 256);
    const codec = resolveCodec(framing, options.codec, maxFrameSize);

    const listeners = new Set<(message: ServerMessage) => void>();
    const statusListeners = new Set<(status: TransportStatus) => void>();
    const pendingBeforeReady: ClientMessage[] = [];

    let status: TransportStatus = "connecting";
    let lastWatermark: bigint | undefined;
    let resumeToken: string | undefined;
    let generation: string | undefined;
    let cursor: ResumeCursor | undefined;
    let closed = false;
    let connGen = 0;

    interface ActiveConn {
      readonly gen: number;
      readonly scope: Scope.Closeable;
      readonly writes: PendingWrites;
      readonly outbound: Queue.Queue<WirePacket | Socket.CloseEvent, Cause.Done>;
    }
    let active: ActiveConn | undefined;

    const notifyMessage = (message: ServerMessage) => {
      for (const listener of [...listeners]) {
        listener(message);
      }
    };

    const setStatus = (next: TransportStatus) => {
      if (status === next) return;
      status = next;
      for (const listener of [...statusListeners]) {
        listener(next);
      }
    };

    const notifyFailure = (message: ClientMessage, error: unknown) => {
      const frame = createPostFailureFrame(message, error, lastWatermark ?? 0n);
      if (frame) notifyMessage(frame);
    };

    const failMessage = (message: ClientMessage, error: unknown) => {
      if (closed) return;
      options.onError?.(error);
      notifyFailure(message, error);
    };

    const failPendingBeforeReady = (error: unknown) => {
      if (pendingBeforeReady.length === 0) return;
      const queued = pendingBeforeReady.splice(0);
      for (const msg of queued) notifyFailure(msg, error);
    };

    const enqueueOutbound = (conn: ActiveConn, msg: ClientMessage) => {
      const packet = conn.writes.add(msg);
      const accepted = Queue.offerUnsafe(conn.outbound, packet);
      if (!accepted) {
        conn.writes.finish(packet);
        failMessage(
          msg,
          new Error(`Effect socket outbound queue full (maxQueueSize=${maxQueueSize})`),
        );
      }
    };

    const closeActiveConnection = (target: ActiveConn | undefined, sendCloseEvent: boolean) => {
      if (!target) return;
      if (active === target) active = undefined;
      if (sendCloseEvent) {
        Queue.offerUnsafe(target.outbound, new Socket.CloseEvent(1000, "Client closing"));
      }
      Queue.endUnsafe(target.outbound);
      target.writes.failAll(failMessage, new Error("Connection closed before send completed"));
      return Scope.close(target.scope, Exit.void);
    };

    const handleDecodedPacket = (conn: ActiveConn, packet: WirePacket) => {
      if (closed || active !== conn) return;

      if (isServerReadyPacket(packet)) {
        resumeToken = packet.resumeToken;
        generation = packet.generation;
        if (!packet.resumed) {
          cursor = { generation: packet.generation, sequence: 0 };
        } else if (cursor) {
          cursor = { generation: packet.generation, sequence: cursor.sequence };
        } else {
          cursor = { generation: packet.generation, sequence: 0 };
        }
        while (pendingBeforeReady.length && active === conn && !closed) {
          enqueueOutbound(conn, pendingBeforeReady.shift()!);
        }
        if (!closed && active === conn) setStatus("open");
        return;
      }

      if (isServerMessagePacket(packet)) {
        if (packet.sequence !== undefined && generation !== undefined) {
          cursor = { generation, sequence: packet.sequence };
        }
        lastWatermark = maxWm(lastWatermark, packet.message.frame.watermark);
        notifyMessage(packet.message);
        return;
      }

      options.onError?.(
        new Error(`Unexpected packet kind received by Effect socket client: ${packet.kind}`),
      );
    };

    const startConnection = (
      isReconnect: boolean,
    ): Effect.Effect<void, Socket.SocketError> =>
      Effect.gen(function* () {
        if (closed) return;
        const previous = active;
        if (previous) {
          yield* closeActiveConnection(previous, true)!;
        }

        const gen = ++connGen;
        if (closed) return;
        setStatus(isReconnect ? "reconnecting" : "connecting");

        const connScope = yield* Scope.fork(parentScope, "parallel");
        const acquired = yield* Effect.exit(
          Effect.gen(function* () {
            const reader = yield* Scope.provide(socket.reader, connScope);
            const writer = yield* Scope.provide(socket.writer, connScope);
            return { reader, writer };
          }).pipe(Effect.onInterrupt(() => Scope.close(connScope, Exit.void))),
        );

        if (Exit.isFailure(acquired)) {
          yield* Scope.close(connScope, Exit.void);
          return yield* Effect.failCause(acquired.cause);
        }

        const { reader, writer } = acquired.value;
        const outbound = yield* Queue.bounded<WirePacket | Socket.CloseEvent, Cause.Done>(
          maxQueueSize,
        );

        const conn: ActiveConn = { gen, scope: connScope, outbound, writes: new PendingWrites() };
        if (closed) {
          yield* Scope.close(connScope, Exit.void);
          return;
        }
        active = conn;

        yield* Scope.addFinalizer(
          connScope,
          Effect.sync(() => {
            Queue.endUnsafe(outbound);
            if (active === conn) {
              active = undefined;
            }
          }),
        );

        const teardownFromFiber = (nextStatus: TransportStatus, err?: unknown) =>
          Effect.sync(() => {
            if (closed || active !== conn) return;
            active = undefined;
            conn.writes.failAll(failMessage, err ?? new Error("Socket closed before send completed"));
            if (err !== undefined) {
              options.onError?.(err);
              failPendingBeforeReady(err);
            } else {
              failPendingBeforeReady(new Error("Effect socket closed before ready"));
            }
            setStatus(nextStatus);
            Queue.endUnsafe(outbound);
            Effect.runFork(Scope.close(connScope, Exit.void));
          });

        // Single ordered outbound writer fiber
        const writerEffect = Stream.runForEach(
          Stream.fromQueue(outbound),
          (item) =>
            Effect.gen(function* () {
              if (Socket.isCloseEvent(item)) {
                yield* writer.write(item).pipe(Effect.ignore);
                return;
              }
              if (closed || active !== conn) return;
              let encoded: string | Uint8Array;
              try {
                encoded = encodeFramedPacket(item, framing, codec, maxFrameSize);
              } catch (encodeErr) {
                if (item.kind === "message" && !isServerMessagePacket(item)) {
                  if (conn.writes.finish(item)) failMessage(item.message, encodeErr);
                } else {
                  yield* teardownFromFiber("error", encodeErr);
                }
                return;
              }
              const writeExit = yield* Effect.exit(writer.write(encoded));
              if (Exit.isFailure(writeExit)) {
                yield* teardownFromFiber("error", Cause.squash(writeExit.cause));
              } else if (item.kind === "message" && !isServerMessagePacket(item)) {
                conn.writes.finish(item);
              }
            }),
        );

        // Dedicated inbound reader fiber
        const readerEffect = Effect.gen(function* () {
          const decoder = createInboundDecoder(framing, codec, maxFrameSize);
          while (!closed && active === conn) {
            const pullExit = yield* Effect.exit(reader.pull);
            if (Exit.isFailure(pullExit)) {
              if (Cause.hasInterruptsOnly(pullExit.cause)) {
                return;
              }
              const err = Cause.squash(pullExit.cause);
              const isClose =
                Socket.isSocketError(err) &&
                err.reason._tag === "SocketCloseError";
              if (isClose) {
                try {
                  decoder.end();
                } catch {
                  /* ignore trailing partial bytes on close */
                }
                yield* teardownFromFiber("closed");
              } else {
                yield* teardownFromFiber("error", err);
              }
              return;
            }

            const batch = pullExit.value;
            for (const chunk of batch) {
              if (closed || active !== conn) return;
              let packets: readonly WirePacket[];
              try {
                packets = decoder.push(chunk);
              } catch (decodeErr) {
                yield* teardownFromFiber("error", decodeErr);
                return;
              }
              for (const packet of packets) {
                if (closed || active !== conn) return;
                handleDecodedPacket(conn, packet);
              }
            }
          }
        });

        yield* Effect.forkIn(writerEffect, connScope);
        yield* Effect.forkIn(readerEffect, connScope);

        // Perform the hello/ready resume envelope handshake
        const hello: ClientHelloPacket = {
          kind: "hello",
          version: 1,
          ...(resumeToken !== undefined ? { resumeToken } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        };
        if (!Queue.offerUnsafe(outbound, hello)) {
          yield* teardownFromFiber("error", new Error("Could not enqueue socket handshake"));
        }
      });

    // Register parent scope finalizer for automatic cleanup
    const attempts = reconnectLoop(
      parentScope,
      startConnection(true).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (closed) return;
            const err = Cause.squash(cause);
            options.onError?.(err);
            setStatus("error");
            failPendingBeforeReady(err);
          }),
        ),
      ),
    );
    yield* Scope.addFinalizer(
      parentScope,
      Effect.gen(function* () {
        if (closed) return;
        closed = true;
        attempts.stop();
        const current = active;
        active = undefined;
        const reason = new Error("Transport closed before send completed");
        current?.writes.failAll(notifyFailure, reason);
        failPendingBeforeReady(reason);
        listeners.clear();
        setStatus("closed");
        statusListeners.clear();
        if (current) {
          Queue.endUnsafe(current.outbound);
          yield* Scope.close(current.scope, Exit.void);
        }
      }),
    );

    // Establish initial connection synchronously within acquisition (propagating SocketError)
    yield* startConnection(false);

    const transport: ManagedTransport = {
      send(message) {
        const clientMsg = message as ClientMessage;
        if (closed) {
          failMessage(clientMsg, new Error("Effect socket transport is closed"));
          return;
        }
        const current = active;
        if (status !== "open" || !current) {
          if (status === "closed" || status === "error") {
            failMessage(
              clientMsg,
              new Error(`Effect socket transport is ${status}`),
            );
            return;
          }
          if (pendingBeforeReady.length >= maxQueueSize) {
            failMessage(
              clientMsg,
              new Error(`Effect socket pending queue full (maxQueueSize=${maxQueueSize})`),
            );
            return;
          }
          pendingBeforeReady.push(clientMsg);
          return;
        }
        enqueueOutbound(current, clientMsg);
      },
      onMessage(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onStatusChange(listener) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      reconnect() {
        if (closed) return;
        attempts.reconnect(() => setStatus("reconnecting"));
      },
      close() {
        if (closed) return;
        closed = true;
        attempts.stop();
        const current = active;
        active = undefined;
        const reason = new Error("Transport closed before send completed");
        current?.writes.failAll(notifyFailure, reason);
        failPendingBeforeReady(reason);
        listeners.clear();
        setStatus("closed");
        statusListeners.clear();
        if (current) {
          const closeEffect = closeActiveConnection(current, true);
          if (closeEffect) {
            Effect.runFork(closeEffect);
          }
        }
      },
      get status() {
        return status;
      },
      get lastWatermark() {
        return lastWatermark;
      },
    };

    return transport;
  });
}

/**
 * Adapts an Effect v4 `SocketServer.SocketServer` into a multi-client UIVM
 * server transport backed by `createConnectionHub`.
 *
 * Every accepted `Socket` gets scoped reader/writer fibers, framing, per-connection
 * `connId` + `session` authentication, bounded replay history, and automatic
 * disconnect cleanup when the peer or scope closes.
 */
export type EffectSocketServer = SocketServer.SocketServer["Service"];

export function fromEffectSocketServer<S = unknown>(
  server: EffectSocketServer,
  options: EffectSocketServerOptions<S>,
): Effect.Effect<EffectSocketServerHandle, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const framing: EffectSocketFraming = options.framing ?? "message";
    const maxFrameSize =
      options.maxFrameSize !== undefined
        ? Math.max(1, options.maxFrameSize)
        : options.maxFrameBytes !== undefined
          ? Math.max(1, options.maxFrameBytes)
          : undefined;
    const maxQueueSize = Math.max(1, options.maxQueueSize ?? 1000);
    const codec = resolveCodec(framing, options.codec, maxFrameSize);

    const hub = createConnectionHub<S>(options);
    const stopped = yield* Deferred.make<void>();
    let closed = false;

    const close = () => {
      if (closed) return;
      closed = true;
      hub.close();
      Deferred.doneUnsafe(stopped, Effect.void);
    };

    yield* Scope.addFinalizer(scope, Effect.sync(close));

    const handleSocket = (socket: Socket.Socket): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          if (closed) return;

          const authExit = yield* Effect.exit(
            Effect.suspend(() => {
              const res = options.authenticate(socket);
              return Effect.isEffect(res) ? res : Effect.succeed(res);
            }),
          );
          if (Exit.isFailure(authExit)) {
            if (!Cause.hasInterruptsOnly(authExit.cause)) {
              options.onError?.(Cause.squash(authExit.cause));
            }
            return;
          }
          const accepted = authExit.value;

          const readerExit = yield* Effect.exit(socket.reader);
          if (Exit.isFailure(readerExit)) {
            if (!Cause.hasInterruptsOnly(readerExit.cause)) {
              options.onError?.(Cause.squash(readerExit.cause));
            }
            return;
          }
          const reader = readerExit.value;
          const writer = yield* socket.writer;

          const outbound = yield* Queue.bounded<
            ServerPacket | Socket.CloseEvent,
            Cause.Done
          >(maxQueueSize);

          const peer: ConnectionPeer = {
            get queuedPackets() {
              return Queue.sizeUnsafe(outbound);
            },
            send(packet) {
              if (!Queue.offerUnsafe(outbound, packet)) {
                throw new Error(
                  `Effect socket server outbound queue full (maxQueueSize=${maxQueueSize})`,
                );
              }
            },
            close(code, reason) {
              Queue.offerUnsafe(
                outbound,
                new Socket.CloseEvent(code ?? 1000, reason),
              );
              Queue.endUnsafe(outbound);
            },
          };

          const handle = hub.attachPeer(peer, accepted);

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              Queue.endUnsafe(outbound);
              handle.disconnect();
            }),
          );

          const writerLoop = Stream.runForEach(
            Stream.fromQueue(outbound),
            (item) =>
              Effect.gen(function* () {
                if (Socket.isCloseEvent(item)) {
                  yield* writer.write(item).pipe(Effect.ignore);
                  return;
                }
                let encoded: string | Uint8Array;
                try {
                  encoded = encodeFramedPacket(item, framing, codec, maxFrameSize);
                } catch (encodeErr) {
                  options.onError?.(encodeErr);
                  yield* writer.write(new Socket.CloseEvent(1011, "Frame encoding failed")).pipe(Effect.ignore);
                  return yield* Effect.fail(encodeErr);
                }
                const writeExit = yield* Effect.exit(writer.write(encoded));
                if (Exit.isFailure(writeExit)) {
                  if (!Cause.hasInterruptsOnly(writeExit.cause)) {
                    options.onError?.(Cause.squash(writeExit.cause));
                  }
                  return yield* Effect.fail(Cause.squash(writeExit.cause));
                }
              }),
          );

          const readerLoop = Effect.gen(function* () {
            const decoder = createInboundDecoder(framing, codec, maxFrameSize);
            while (!closed) {
              const pullExit = yield* Effect.exit(reader.pull);
              if (Exit.isFailure(pullExit)) {
                if (Cause.hasInterruptsOnly(pullExit.cause)) return;
                const err = Cause.squash(pullExit.cause);
                const isClose =
                  Socket.isSocketError(err) &&
                  err.reason._tag === "SocketCloseError";
                if (isClose) {
                  try {
                    decoder.end();
                  } catch {
                    /* ignore partial bytes on close */
                  }
                } else {
                  options.onError?.(err);
                }
                return;
              }

              const batch = pullExit.value;
              for (const chunk of batch) {
                if (closed) return;
                let packets: readonly WirePacket[];
                try {
                  packets = decoder.push(chunk);
                } catch (decodeErr) {
                  options.onError?.(decodeErr);
                  peer.close(1003, "Invalid protocol frame");
                  return;
                }
                for (const packet of packets) {
                  if (closed) return;
                  if (!isClientPacket(packet)) {
                    options.onError?.(
                      new Error(
                        `Expected client wire packet on Effect socket server, got ${packet.kind}`,
                      ),
                    );
                    peer.close(1002, "Unexpected packet kind");
                    return;
                  }
                  handle.receive(packet);
                }
              }
            }
          });

          // Racing reader and writer ensures either side closing/failing interrupts its sibling immediately.
          yield* Effect.raceFirst(readerLoop, writerLoop).pipe(Effect.ignore);
        }),
      );

    const run = Effect.raceFirst(
      server.run((socket) => handleSocket(socket)),
      Deferred.await(stopped).pipe(Effect.andThen(Effect.interrupt)),
    ).pipe(Effect.ensuring(Effect.sync(close)));

    return {
      serverTransport: hub.serverTransport,
      run,
      close,
    };
  });
}
