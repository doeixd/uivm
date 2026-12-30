/**
 * Versioned Effect RPC v2 (`effect/rpc`) transport integration for `@doeixd/uivm`.
 *
 * Uses a 2-procedure envelope contract (`uivm.v2.open` + `uivm.v2.send`) backed
 * by `createConnectionHub` so all 10 `ClientMessage` variants, session-bound
 * resume tokens, bounded replay history, presence broadcast, and HTTP/WebSocket/
 * Worker/Socket RPC protocols work uniformly (including `RpcSerialization.layerSchemaBinary()`).
 *
 * Preserves legacy `packages/planner/src/rpc.ts` (`@doeixd/uivm/rpc`) untouched.
 */
import { Cause, Effect, Exit, type Layer, Queue, Schema, Scope, Stream } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import type {
  ClientMessage,
  ServerMessage,
  Transport,
  TransportStatus,
} from "../transport.js";
import { PendingWrites, reconnectLoop } from "./lifecycle.js";
import { createPostFailureFrame } from "../transport-internal.js";
import { ClientMessageSchema } from "../protocol/messages.js";
import {
  ResumeCursorSchema,
  ServerPacketSchema,
  isServerMessagePacket,
  isServerReadyPacket,
  type AcceptedConnection,
  type ConnectionOptions,
  type ManagedTransport,
  type ResumeCursor,
  type ServerPacket,
} from "../protocol/envelope.js";
import {
  createConnectionHub,
  type AttachedPeerHandle,
  type ConnectionPeer,
} from "../transports/internal/connection-hub.js";

/** Typed protocol error returned by `uivm.v2.open` and `uivm.v2.send`. */
export const ProtocolErrorSchema = Schema.Struct({
  _tag: Schema.Literal("UivmProtocolError"),
  code: Schema.String,
  message: Schema.String,
});

export type UivmProtocolError = Schema.Schema.Type<typeof ProtocolErrorSchema>;

export const makeProtocolError = (
  code: string,
  message: string,
): UivmProtocolError => ({
  _tag: "UivmProtocolError",
  code,
  message,
});

/** Opens or resumes a logical UIVM connection stream, emitting `ready` + `ServerPacket` frames. */
export const OpenRpc = Rpc.make("uivm.v2.open", {
  payload: {
    resumeToken: Schema.optionalKey(Schema.String),
    cursor: Schema.optionalKey(ResumeCursorSchema),
  },
  success: ServerPacketSchema,
  error: ProtocolErrorSchema,
  stream: true,
});

/** Sends any of the 10 `ClientMessage` variants for the connection identified by `connectionToken`. */
export const SendRpc = Rpc.make("uivm.v2.send", {
  payload: {
    connectionToken: Schema.String,
    message: ClientMessageSchema,
  },
  success: Schema.Void,
  error: ProtocolErrorSchema,
});

/** Versioned Effect v4 RPC v2 group for `@doeixd/uivm`. */
export const UivmRpcGroupV2 = RpcGroup.make(OpenRpc, SendRpc);

/** Factory returning the canonical `UivmRpcGroupV2` contract. */
export function createUivmRpcGroup() {
  return UivmRpcGroupV2;
}

export type UivmRpcsV2 = RpcGroup.Rpcs<typeof UivmRpcGroupV2>;
export type UivmRpcClientV2 = RpcClient.RpcClient<UivmRpcsV2, any>;

export interface UivmRpcServerBridgeOptions<S = unknown>
  extends ConnectionOptions {
  /**
   * Optional session resolver invoked for `uivm.v2.open` and `uivm.v2.send`.
   * When provided, `uivm.v2.send` enforces that the resolved `sessionKey` owns
   * the `connectionToken`.
   */
  readonly resolveSession?: (
    headers?: Readonly<Record<string, string>>,
  ) => AcceptedConnection<S> | Effect.Effect<AcceptedConnection<S>, unknown>;
}

export interface UivmRpcServerBridge {
  /** Pass to `createServer({ transport: bridge.serverTransport, ... })` or `server.attachTransport(...)`. */
  readonly serverTransport: Transport;
  /** Provide to `RpcServer.layer(UivmRpcGroupV2)` or `RpcTest.makeClient(UivmRpcGroupV2)`. */
  readonly handlersLayer: Layer.Layer<Rpc.ToHandler<UivmRpcsV2>>;
  /** End all open RPC streams, cancel lease timers, and shut down the hub. */
  readonly close: () => void;
}

/**
 * Creates a multi-client Effect RPC v2 server bridge backed by `createConnectionHub`.
 *
 * `uivm.v2.open` streams `ready` (carrying the server-issued `resumeToken` as
 * `connectionToken`) and all unicast/presence `ServerPacket`s, cleaning up automatically
 * when the stream is interrupted or closed. `uivm.v2.send` routes by `connectionToken`
 * (compatible with stateless HTTP RPC as well as WebSocket/Socket/Worker RPC) and
 * verifies `sessionKey` ownership when `resolveSession` is supplied.
 */
export function createUivmRpcServerBridge<S = unknown>(
  options: UivmRpcServerBridgeOptions<S> = {},
): UivmRpcServerBridge {
  const hub = createConnectionHub<S>(options);
  const tokenHandles = new Map<
    string,
    { readonly handle: AttachedPeerHandle; readonly sessionKey: string }
  >();
  const activeQueues = new Set<Queue.Queue<ServerPacket, Cause.Done>>();
  let closed = false;

  const resolveAccepted = (
    headers: Readonly<Record<string, string>> | undefined,
  ): Effect.Effect<AcceptedConnection<S>, UivmProtocolError> => {
    if (!options.resolveSession) {
      return Effect.succeed({
        session: undefined as S,
        sessionKey: "default",
      });
    }
    return Effect.try({
      try: () => options.resolveSession!(headers),
      catch: (err) =>
        makeProtocolError(
          "UNAUTHORIZED",
          err instanceof Error ? err.message : String(err),
        ),
    }).pipe(
      Effect.flatMap((res) =>
        Effect.isEffect(res)
          ? res.pipe(
              Effect.mapError((err) =>
                makeProtocolError(
                  "UNAUTHORIZED",
                  err instanceof Error ? err.message : String(err),
                ),
              ),
            )
          : Effect.succeed(res),
      ),
    );
  };

  const handlersLayer = UivmRpcGroupV2.toLayer({
    "uivm.v2.open": (payload, rpcOptions) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (closed) {
            return yield* Effect.fail(
              makeProtocolError("CLOSED", "RPC server bridge is closed"),
            );
          }

          const accepted = yield* resolveAccepted(rpcOptions.headers);
          const queue = yield* Queue.unbounded<ServerPacket, Cause.Done>();
          if (closed) {
            return yield* Effect.fail(makeProtocolError("CLOSED", "RPC server bridge is closed"));
          }
          activeQueues.add(queue);

          const peer: ConnectionPeer = {
            get queuedPackets() {
              return Queue.sizeUnsafe(queue);
            },
            send(packet) {
              if (!Queue.offerUnsafe(queue, packet)) {
                throw new Error("RPC server stream queue closed");
              }
            },
            close() {
              activeQueues.delete(queue);
              Queue.endUnsafe(queue);
            },
          };

          const handle = hub.attachPeer(peer, accepted);
          handle.receive({
            kind: "hello",
            version: 1,
            ...(payload.resumeToken !== undefined
              ? { resumeToken: payload.resumeToken }
              : {}),
            ...(payload.cursor !== undefined ? { cursor: payload.cursor } : {}),
          });

          const connectionToken = handle.getResumeToken();
          if (connectionToken) {
            tokenHandles.set(connectionToken, {
              handle,
              sessionKey: accepted.sessionKey,
            });
          }

          return Stream.fromQueue(queue).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                activeQueues.delete(queue);
                Queue.endUnsafe(queue);
                if (
                  connectionToken &&
                  tokenHandles.get(connectionToken)?.handle === handle
                ) {
                  tokenHandles.delete(connectionToken);
                }
                handle.disconnect();
              }),
            ),
          );
        }),
      ),

    "uivm.v2.send": (payload, rpcOptions) =>
      Effect.gen(function* () {
        if (closed) {
          return yield* Effect.fail(
            makeProtocolError("CLOSED", "RPC server bridge is closed"),
          );
        }

        const entry = tokenHandles.get(payload.connectionToken);
        if (!entry) {
          return yield* Effect.fail(
            makeProtocolError(
              "UNKNOWN_CONNECTION",
              "Unknown or expired connectionToken",
            ),
          );
        }

        if (options.resolveSession) {
          const accepted = yield* resolveAccepted(rpcOptions.headers);
          if (accepted.sessionKey !== entry.sessionKey) {
            return yield* Effect.fail(
              makeProtocolError(
                "FORBIDDEN",
                "Session does not own connectionToken",
              ),
            );
          }
        }

        // Yield once before dispatching so in-process transports (e.g. RpcTest)
        // never synchronously re-enter an active TanStack DB flush.
        yield* Effect.yieldNow;
        if (closed) {
          return yield* Effect.fail(
            makeProtocolError("CLOSED", "RPC server bridge is closed"),
          );
        }
        if (tokenHandles.get(payload.connectionToken) !== entry || !entry.handle.isAttached()) {
          return yield* Effect.fail(makeProtocolError(
            "STALE_CONNECTION", "RPC connection replaced or detached during send",
          ));
        }
        entry.handle.receive({
          kind: "message",
          message: payload.message as ClientMessage,
        });
      }),
  });

  const close = () => {
    if (closed) return;
    closed = true;
    for (const queue of [...activeQueues]) {
      Queue.endUnsafe(queue);
    }
    activeQueues.clear();
    tokenHandles.clear();
    hub.close();
  };

  return {
    serverTransport: hub.serverTransport,
    handlersLayer,
    close,
  };
}

export interface EffectRpcClientOptions {
  /** Maximum bounded outbound send queue capacity. Defaults to `256`. */
  readonly maxQueueSize?: number;
  /** Optional headers attached to `uivm.v2.open` and `uivm.v2.send` RPC calls. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional error callback for RPC stream or send errors. */
  readonly onError?: (err: unknown) => void;
}

const stripUndefinedKeys = <T extends Record<string, unknown>>(obj: T): T => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
};

/**
 * Strips explicit `undefined` values from `ClientMessage` protocol fields
 * (and `mutateBatch.ops` entries) so `Schema.optionalKey` validation inside
 * `RpcClient` succeeds without mutating user `row`, `input`, `params`, or `data`.
 */
const normalizeClientMessageForSchema = (msg: ClientMessage): ClientMessage => {
  const cleaned = stripUndefinedKeys(msg as unknown as Record<string, unknown>);
  if (cleaned.type === "mutateBatch" && Array.isArray(cleaned.ops)) {
    cleaned.ops = cleaned.ops.map((op) =>
      op && typeof op === "object"
        ? stripUndefinedKeys(op as Record<string, unknown>)
        : op,
    );
  }
  return cleaned as unknown as ClientMessage;
};

/**
 * Wraps an already-constructed `UivmRpcClientV2` (e.g. from `RpcTest.makeClient(UivmRpcGroupV2)`
 * or `RpcClient.make(UivmRpcGroupV2)`) into a scoped `@doeixd/uivm` `ManagedTransport`.
 *
 * Opens the `uivm.v2.open` stream inside the current `Scope`, captures `connectionToken`
 * from the server's `ready` packet, strictly serializes outbound `uivm.v2.send` calls,
 * tracks live `status` / `lastWatermark`, and supports `reconnect()` and clean scope teardown.
 */
export function fromEffectRpcClient(
  rpcClient: UivmRpcClientV2,
  options: EffectRpcClientOptions = {},
): Effect.Effect<ManagedTransport, never, Scope.Scope> {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope;
    const maxQueueSize = Math.max(1, options.maxQueueSize ?? 256);

    const listeners = new Set<(message: ServerMessage) => void>();
    const statusListeners = new Set<(status: TransportStatus) => void>();
    const pendingBeforeReady: ClientMessage[] = [];

    let status: TransportStatus = "connecting";
    let lastWatermark: bigint | undefined;
    let resumeToken: string | undefined;
    let generation: string | undefined;
    let cursor: ResumeCursor | undefined;
    let closed = false;

    interface ActiveStream {
      readonly scope: Scope.Closeable;
      readonly writes: PendingWrites;
      readonly outbound: Queue.Queue<{ readonly message: ClientMessage }, Cause.Done>;
      connectionToken: string | undefined;
    }
    let active: ActiveStream | undefined;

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

    const enqueueOutbound = (conn: ActiveStream, msg: ClientMessage) => {
      const packet = conn.writes.add(msg);
      const accepted = Queue.offerUnsafe(conn.outbound, packet);
      if (!accepted) {
        conn.writes.finish(packet);
        failMessage(
          msg,
          new Error(`Effect RPC outbound queue full (maxQueueSize=${maxQueueSize})`),
        );
      }
    };

    const closeActiveStream = (target: ActiveStream | undefined) => {
      if (!target) return Effect.void;
      if (active === target) active = undefined;
      Queue.endUnsafe(target.outbound);
      target.writes.failAll(failMessage, new Error("Connection closed before send completed"));
      return Scope.close(target.scope, Exit.void);
    };

    const openStream = (isReconnect: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (closed) return;
        const previous = active;
        if (previous) {
          yield* closeActiveStream(previous);
        }

        if (closed) return;
        setStatus(isReconnect ? "reconnecting" : "connecting");

        const connScope = yield* Scope.fork(parentScope, "parallel");
        const outbound = yield* Queue.bounded<{ readonly message: ClientMessage }, Cause.Done>(
          maxQueueSize,
        );
        const conn: ActiveStream = {
          scope: connScope,
          writes: new PendingWrites(),
          outbound,
          connectionToken: undefined,
        };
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

        const callOpts = options.headers
          ? { headers: options.headers }
          : undefined;

        // Single ordered outbound writer fiber serializing uivm.v2.send calls
        const writerEffect = Stream.runForEach(
          Stream.fromQueue(outbound),
          (packet) =>
            Effect.gen(function* () {
              if (closed || active !== conn) return;
              const msg = packet.message;
              const token = conn.connectionToken;
              if (!token) {
                conn.writes.finish(packet);
                failMessage(msg, new Error("RPC connectionToken unavailable"));
                return;
              }
              const sendEffect = rpcClient["uivm.v2.send"](
                {
                  connectionToken: token,
                  message: normalizeClientMessageForSchema(msg) as any,
                },
                callOpts,
              ) as unknown as Effect.Effect<void, unknown>;
              const sendExit = yield* Effect.exit(sendEffect);
              if (!conn.writes.finish(packet)) return;
              if (Exit.isFailure(sendExit)) {
                failMessage(msg, Cause.squash(sendExit.cause));
              }
            }),
        );

        const handlePacket = (packet: ServerPacket) => {
          if (closed || active !== conn) return;

          if (isServerReadyPacket(packet)) {
            conn.connectionToken = packet.resumeToken;
            resumeToken = packet.resumeToken;
            generation = packet.generation;
            if (!packet.resumed) {
              cursor = { generation: packet.generation, sequence: 0 };
            } else if (cursor) {
              cursor = {
                generation: packet.generation,
                sequence: cursor.sequence,
              };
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
            const wm = packet.message.frame.watermark;
            if (lastWatermark === undefined || wm > lastWatermark) {
              lastWatermark = wm;
            }
            notifyMessage(packet.message);
          }
        };

        const stream = rpcClient["uivm.v2.open"](
          {
            ...(resumeToken !== undefined ? { resumeToken } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
          },
          callOpts,
        ) as unknown as Stream.Stream<ServerPacket, unknown>;

        const readerEffect = Stream.runForEach(stream, (packet) =>
          Effect.sync(() => handlePacket(packet)),
        ).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (closed || active !== conn) return;
              active = undefined;
              Queue.endUnsafe(outbound);
              conn.writes.failAll(failMessage, new Error("RPC stream closed before send completed"));
              if (Exit.isFailure(exit)) {
                const err = Cause.squash(exit.cause);
                options.onError?.(err);
                failPendingBeforeReady(err);
                setStatus("error");
              } else {
                failPendingBeforeReady(
                  new Error("Effect RPC stream closed before ready"),
                );
                setStatus("closed");
              }
              Effect.runFork(Scope.close(connScope, Exit.void));
            }),
          ),
          Effect.ignore,
        );

        yield* Effect.forkIn(writerEffect, connScope);
        yield* Effect.forkIn(readerEffect, connScope);
      });

    const attempts = reconnectLoop(
      parentScope,
      openStream(true),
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

    yield* openStream(false);

    return {
      send(message) {
        const clientMsg = message as ClientMessage;
        if (closed) {
          failMessage(clientMsg, new Error("Effect RPC transport is closed"));
          return;
        }
        const current = active;
        if (status !== "open" || !current || !current.connectionToken) {
          if (status === "closed" || status === "error") {
            failMessage(
              clientMsg,
              new Error(`Effect RPC transport is ${status}`),
            );
            return;
          }
          if (pendingBeforeReady.length >= maxQueueSize) {
            failMessage(
              clientMsg,
              new Error(
                `Effect RPC pending queue full (maxQueueSize=${maxQueueSize})`,
              ),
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
          Effect.runFork(closeActiveStream(current));
        }
      },
      get status() {
        return status;
      },
      get lastWatermark() {
        return lastWatermark;
      },
    };
  });
}

/**
 * Builds a scoped `@doeixd/uivm` `ManagedTransport` from the ambient Effect v4
 * `RpcClient.Protocol` service (HTTP, WebSocket, Socket, Worker, or Stdio RPC).
 *
 * Every open stream and its sends must reach the same bridge. For Worker RPC,
 * use `RpcClient.layerProtocolWorker({ size: 1, concurrency: 2 })` for one client.
 * Reserve one slot per long-running open stream plus capacity for unary sends.
 * For HTTP use matching streaming serialization on both sides, for example
 * `RpcSerialization.layerNdjson` or `RpcSerialization.layerSchemaBinary()`.
 * Ordinary buffered JSON cannot deliver ready until the stream ends.
 */
export function fromEffectRpcProtocol(
  options: EffectRpcClientOptions = {},
): Effect.Effect<ManagedTransport, never, RpcClient.Protocol | Scope.Scope> {
  return Effect.gen(function* () {
    const rpcClient = yield* RpcClient.make(UivmRpcGroupV2);
    return yield* fromEffectRpcClient(rpcClient as UivmRpcClientV2, options);
  });
}
