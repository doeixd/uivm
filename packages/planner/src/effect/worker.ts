/**
 * Effect v4 `Worker` and `WorkerRunner` transport adapters for `@doeixd/uivm`.
 *
 * Uses `createStructuredPacketCodec()` by default so `DeltaFrame` values are
 * converted into plain structured-cloneable wire objects rather than cloning
 * live Effect `AsyncResult` / `Cause` / `Option` instances directly.
 */
import { Cause, Deferred, Effect, Exit, Queue, Scope, Stream } from "effect";
import type { Worker, WorkerRunner } from "effect/workers";
import type { WorkerError } from "effect/workers/WorkerError";
import type {
  ClientMessage,
  ServerMessage,
  Transport,
  TransportStatus,
} from "../transport.js";
import { PendingWrites, reconnectLoop } from "./lifecycle.js";
import { createPostFailureFrame } from "../transport-internal.js";
import {
  createStructuredPacketCodec,
  type StructuredPacketCodec,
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
  createConnectionHub,
  type AttachedPeerHandle,
  type ConnectionPeer,
} from "../transports/internal/connection-hub.js";

export interface EffectWorkerTransportOptions {
  /** Plain-object structured-clone codec (defaults to `createStructuredPacketCodec()`). */
  readonly codec?: StructuredPacketCodec;
  /** Maximum bounded outbound queue capacity. Defaults to `256`. */
  readonly maxQueueSize?: number;
  /** Optional error callback for worker, decode, send, or protocol errors. */
  readonly onError?: (err: unknown) => void;
}

export interface EffectWorkerRunnerOptions<S = unknown> extends ConnectionOptions {
  /** Maps an Effect `WorkerRunner` numeric `portId` to its authenticated session + `sessionKey`. */
  readonly sessionForPort: (portId: number) => AcceptedConnection<S>;
  /** Plain-object structured-clone codec (defaults to `createStructuredPacketCodec()`). */
  readonly codec?: StructuredPacketCodec;
  /** Optional error callback for decode, protocol, or send errors. */
  readonly onError?: (err: unknown, ctx?: { readonly portId: number }) => void;
}

export interface EffectWorkerRunnerHandle {
  /** Pass to `createServer({ transport: handle.serverTransport, ... })` or `server.attachTransport(...)`. */
  readonly serverTransport: Transport;
  /** Runs the `WorkerRunner` receive loop and observes `runner.disconnects` when present. */
  readonly run: Effect.Effect<void, WorkerError>;
  /** Close all active port attachments, cancel lease timers, and shut down the hub. */
  readonly close: () => void;
}

const maxWm = (cur: bigint | undefined, next: bigint): bigint =>
  cur === undefined || next > cur ? next : cur;

/**
 * Adapts an Effect v4 `Worker.Worker` into a scoped `@doeixd/uivm` `ManagedTransport`.
 *
 * Uses `createStructuredPacketCodec()` by default, runs a scoped inbound `worker.run(...)`
 * fiber and an ordered outbound `worker.send(...)` writer fiber, performs the `hello`/`ready`
 * resume handshake, and tears down cleanly when closed or when the enclosing `Scope` closes.
 */
export function fromEffectWorker(
  worker: Worker.Worker<unknown, unknown>,
  options: EffectWorkerTransportOptions = {},
): Effect.Effect<ManagedTransport, never, Scope.Scope> {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope;
    const codec = options.codec ?? createStructuredPacketCodec();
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

    interface Connection {
      readonly scope: Scope.Closeable;
      readonly send: (msg: ClientMessage) => void;
      readonly writes: PendingWrites;
    }
    let active: Connection | undefined;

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

    const start = Effect.gen(function* () {
      if (closed) return;
      const prior = active;
      active = undefined;
      if (prior) {
        prior.writes.failAll(failMessage, new Error("Worker replaced before send completed"));
        yield* Scope.close(prior.scope, Exit.void);
      }
      if (closed) return;
      const connScope = yield* Scope.fork(parentScope, "parallel");
      const outbound = yield* Queue.bounded<WirePacket, Cause.Done>(maxQueueSize);
      const writes = new PendingWrites();
      if (closed) {
        yield* Scope.close(connScope, Exit.void);
        return;
      }

      const sendHello = () => {
        if (closed) return;
        const hello: ClientHelloPacket = {
          kind: "hello",
          version: 1,
          ...(resumeToken !== undefined ? { resumeToken } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        };
        if (!Queue.offerUnsafe(outbound, hello)) {
          teardown(new Error("Could not enqueue worker handshake"));
        }
      };

      const enqueueOutbound = (msg: ClientMessage) => {
        const packet = writes.add(msg);
        const accepted = Queue.offerUnsafe(outbound, packet);
        if (!accepted) {
          writes.finish(packet);
          failMessage(
            msg,
            new Error(`Effect worker outbound queue full (maxQueueSize=${maxQueueSize})`),
          );
        }
      };

      const conn = { scope: connScope, send: enqueueOutbound, writes };
      active = conn;
      const teardown = (error: unknown) => {
        if (closed || active !== conn) return;
        active = undefined;
        Queue.endUnsafe(outbound);
        Effect.runFork(Scope.close(connScope, Exit.void));
        setStatus("error");
        options.onError?.(error);
        failPendingBeforeReady(error);
        writes.failAll(failMessage, error);
      };

      const handleIncoming = (raw: unknown) => {
        if (closed || active !== conn) return;
        let packet: WirePacket;
        try {
          packet = codec.decode(raw);
        } catch (decodeErr) {
          options.onError?.(decodeErr);
          return;
        }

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
          while (pendingBeforeReady.length && !closed && active === conn) {
            enqueueOutbound(pendingBeforeReady.shift()!);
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
          new Error(`Unexpected packet kind received by Effect worker client: ${packet.kind}`),
        );
      };

      // Single ordered outbound writer fiber
      const writerEffect = Stream.runForEach(
        Stream.fromQueue(outbound),
        (packet) =>
          Effect.gen(function* () {
            if (closed || active !== conn) return;
            let encoded: unknown;
            try {
              encoded = codec.encode(packet);
            } catch (encodeErr) {
              if (packet.kind === "message" && !isServerMessagePacket(packet)) {
                if (writes.finish(packet)) failMessage(packet.message, encodeErr);
              } else {
                teardown(encodeErr);
              }
              return;
            }
            const sendExit = yield* Effect.exit(worker.send(encoded));
            if (Exit.isFailure(sendExit)) {
              teardown(Cause.squash(sendExit.cause));
            } else if (packet.kind === "message" && !isServerMessagePacket(packet)) {
              writes.finish(packet);
            }
          }),
      );

      const readerEffect = worker
        .run((raw) => Effect.sync(() => handleIncoming(raw)))
        .pipe(
          Effect.onExit((exit) => Effect.sync(() => {
            teardown(Exit.isFailure(exit) ? Cause.squash(exit.cause) : new Error("Worker stopped"));
          })),
          Effect.ignore,
        );

      yield* Scope.addFinalizer(
        connScope,
        Effect.sync(() => {
          Queue.endUnsafe(outbound);
        }),
      );

      yield* Effect.forkIn(writerEffect, connScope);
      yield* Effect.forkIn(readerEffect, connScope);
      if (active === conn) sendHello();
    });

    const attempts = reconnectLoop(parentScope, start);
    yield* Scope.addFinalizer(
      parentScope,
      Effect.gen(function* () {
        if (closed) return;
        closed = true;
        const reason = new Error("Transport closed before send completed");
        active?.writes.failAll(notifyFailure, reason);
        failPendingBeforeReady(reason);
        listeners.clear();
        setStatus("closed");
        statusListeners.clear();
        attempts.stop();
        if (active) yield* Scope.close(active.scope, Exit.void);
        active = undefined;
      }),
    );

    yield* start;

    return {
      send(message) {
        const clientMsg = message as ClientMessage;
        if (closed) {
          failMessage(clientMsg, new Error("Effect worker transport is closed"));
          return;
        }
        if (status !== "open" || !active) {
          if (status === "closed" || status === "error") {
            failMessage(
              clientMsg,
              new Error(`Effect worker transport is ${status}`),
            );
            return;
          }
          if (pendingBeforeReady.length >= maxQueueSize) {
            failMessage(
              clientMsg,
              new Error(`Effect worker pending queue full (maxQueueSize=${maxQueueSize})`),
            );
            return;
          }
          pendingBeforeReady.push(clientMsg);
          return;
        }
        active.send(clientMsg);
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
        const reason = new Error("Transport closed before send completed");
        active?.writes.failAll(notifyFailure, reason);
        failPendingBeforeReady(reason);
        listeners.clear();
        setStatus("closed");
        statusListeners.clear();
        attempts.stop();
        if (active) Effect.runFork(Scope.close(active.scope, Exit.void));
        active = undefined;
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
 * Adapts an Effect v4 `WorkerRunner.WorkerRunner` into a multi-port UIVM server
 * transport backed by `createConnectionHub`.
 *
 * Maps each `portId` to its own attached peer handle and session, observes
 * `runner.disconnects` when exposed by the runner platform, and tears down
 * cleanly when closed or when the enclosing `Scope` closes.
 */
export function fromEffectWorkerRunner<S = unknown>(
  runner: WorkerRunner.WorkerRunner<unknown, unknown>,
  options: EffectWorkerRunnerOptions<S>,
): Effect.Effect<EffectWorkerRunnerHandle, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const codec = options.codec ?? createStructuredPacketCodec();
    const hub = createConnectionHub<S>(options);
    const stopped = yield* Deferred.make<void>();
    const ports = new Map<number, AttachedPeerHandle>();
    let closed = false;

    const detachPort = (portId: number, expected?: AttachedPeerHandle) => {
      const handle = ports.get(portId);
      if (!handle) return;
      if (expected !== undefined && handle !== expected) return;
      ports.delete(portId);
      handle.disconnect();
    };

    const getOrAttachPort = (portId: number): AttachedPeerHandle => {
      const existing = ports.get(portId);
      if (existing) return existing;
      const accepted = options.sessionForPort(portId);
      let handle!: AttachedPeerHandle;
      const peer: ConnectionPeer = {
        send(packet: ServerPacket) {
          const encoded = codec.encode(packet);
          runner.sendUnsafe(portId, encoded);
        },
        close() {
          detachPort(portId, handle);
        },
      };
      handle = hub.attachPeer(peer, accepted);
      ports.set(portId, handle);
      return handle;
    };

    const close = () => {
      if (closed) return;
      closed = true;
      const activeHandles = [...ports.values()];
      ports.clear();
      for (const handle of activeHandles) {
        handle.disconnect();
      }
      hub.close();
      Deferred.doneUnsafe(stopped, Effect.void);
    };

    yield* Scope.addFinalizer(scope, Effect.sync(close));

    const loop: Effect.Effect<void, WorkerError> = Effect.scoped(
      Effect.gen(function* () {
        if (runner.disconnects !== undefined) {
          yield* Effect.forkScoped(
            Stream.runForEach(
              Stream.fromQueue(runner.disconnects),
              (portId) =>
                Effect.sync(() => {
                  detachPort(portId);
                }),
            ).pipe(Effect.ignore),
          );
        }

        yield* runner.run((portId, rawMessage) =>
          Effect.sync(() => {
            if (closed) return;
            let decoded: WirePacket;
            try {
              decoded = codec.decode(rawMessage);
            } catch (decodeErr) {
              options.onError?.(decodeErr, { portId });
              return;
            }
            if (!isClientPacket(decoded)) {
              options.onError?.(
                new Error(
                  `Expected client wire packet on Effect worker runner port ${portId}, got ${decoded.kind}`,
                ),
                { portId },
              );
              return;
            }
            const handle = getOrAttachPort(portId);
            handle.receive(decoded);
          }),
        );
      }),
    );

    const run = Effect.raceFirst(loop, Deferred.await(stopped)).pipe(
      Effect.ensuring(Effect.sync(close)),
    );
    return {
      serverTransport: hub.serverTransport,
      run,
      close,
    };
  });
}
