/**
 * Optional Effect RPC (`effect/rpc`) transport adapter for `@doeixd/uivm`.
 *
 * Kept in its own subpath (`@doeixd/uivm/rpc` / `@doeixd/uivm-planner/rpc`) so
 * core browser bundles never pay for `effect/rpc` unless opted into.
 *
 * Works with every Effect RPC protocol layer (`layerProtocolSocket`,
 * `layerProtocolHttp`, `layerProtocolWorker`, `RpcTest.makeClient`) and wire
 * serializer (`layerJson`, `layerNdjson`, `layerSchemaBinary`).
 */
import { Cause, Effect, Fiber, Queue, Schema, Stream } from "effect";
import { Rpc, RpcGroup, type RpcClient } from "effect/rpc";
import { DeltaFrameSchema, type DeltaFrame } from "@doeixd/uivm-core";
import type { ClientMessage, ServerMessage, Transport, TransportStatus } from "./transport.js";

const ParamsSchema = Schema.Record(Schema.String, Schema.Array(Schema.Unknown));

export const SubscribeRpc = Rpc.make("uivm.subscribe", {
  payload: {
    cutId: Schema.String,
    view: Schema.String,
    params: ParamsSchema,
    paramEpoch: Schema.optionalKey(Schema.Number),
  },
  success: DeltaFrameSchema,
  stream: true,
});

export const UpdateParamsRpc = Rpc.make("uivm.updateParams", {
  payload: {
    cutId: Schema.String,
    params: ParamsSchema,
    paramEpoch: Schema.optionalKey(Schema.Number),
  },
  success: Schema.Void,
});

export const UnsubscribeRpc = Rpc.make("uivm.unsubscribe", {
  payload: {
    cutId: Schema.String,
  },
  success: Schema.Void,
});

export const MutateRpc = Rpc.make("uivm.mutate", {
  payload: {
    clientSeq: Schema.Number,
    clientId: Schema.optionalKey(Schema.String),
    table: Schema.String,
    op: Schema.Literals(["insert", "update", "delete"]),
    key: Schema.String,
    row: Schema.optionalKey(Schema.Unknown),
  },
  success: DeltaFrameSchema,
});

const BatchOpSchema = Schema.Struct({
  table: Schema.String,
  op: Schema.Literals(["insert", "update", "delete", "atomic"]),
  key: Schema.String,
  row: Schema.optionalKey(Schema.Unknown),
});

export const MutateBatchRpc = Rpc.make("uivm.mutateBatch", {
  payload: {
    clientSeq: Schema.Number,
    clientId: Schema.optionalKey(Schema.String),
    ops: Schema.Array(BatchOpSchema),
  },
  success: DeltaFrameSchema,
});

/** Shared typed Effect `RpcGroup` for `@doeixd/uivm` cut streams & mutations. */
export const IvmRpcGroup = RpcGroup.make(
  SubscribeRpc,
  UpdateParamsRpc,
  UnsubscribeRpc,
  MutateRpc,
  MutateBatchRpc,
);

export type IvmRpcs = RpcGroup.Rpcs<typeof IvmRpcGroup>;
export type IvmRpcClient = RpcClient.RpcClient<IvmRpcs, any>;

export interface RpcServerBridge {
  /** Pass to `createServer({ transport: bridge.serverTransport, ... })`. */
  readonly serverTransport: Transport;
  /** Provide to `RpcServer.layer(IvmRpcGroup)` or `RpcTest.makeClient(IvmRpcGroup)`. */
  readonly handlersLayer: ReturnType<typeof IvmRpcGroup.toLayer>;
  /** End all active RPC cut streams and reject pending acks. */
  dispose(): void;
}

/**
 * Bridges an `IvmServer` to Effect RPC handlers (`IvmRpcGroup`).
 */
export function createRpcServerBridge(): RpcServerBridge {
  const inboundListeners = new Set<(message: ClientMessage) => void>();
  const cutQueues = new Map<string, Queue.Queue<DeltaFrame, Cause.Done>>();
  const pendingAcks = new Map<
    string,
    { resolve(frame: DeltaFrame): void; reject(error: unknown): void }
  >();
  const ackKey = (clientSeq: number, clientId?: string) => `${clientId ?? ""}:${clientSeq}`;
  let serverWatermark: bigint | undefined;
  let disposed = false;

  const dispatchInbound = (message: ClientMessage) => {
    // Dispatch on a microtask so in-process RPC transports (e.g. RpcTest) never
    // re-enter a caller's active TanStack DB change-event flush synchronously.
    queueMicrotask(() => {
      if (disposed) return;
      for (const listener of [...inboundListeners]) listener(message);
    });
  };

  const serverTransport: Transport = {
    send(message) {
      if (disposed) return;
      const serverMsg = message as ServerMessage;
      if (!serverMsg || serverMsg.type !== "frame") return;
      const frame = serverMsg.frame;
      if (serverWatermark === undefined || frame.watermark > serverWatermark) {
        serverWatermark = frame.watermark;
      }
      if (frame.cutId === "@ack") {
        for (const delta of frame.deltas) {
          if (delta.ackClientSeq === undefined) continue;
          const primaryKey = ackKey(delta.ackClientSeq, frame.clientId);
          const fallbackKey = ackKey(delta.ackClientSeq, undefined);
          const pending = pendingAcks.get(primaryKey) ?? pendingAcks.get(fallbackKey);
          if (pending) {
            pendingAcks.delete(pendingAcks.has(primaryKey) ? primaryKey : fallbackKey);
            pending.resolve(frame);
          }
        }
        return;
      }
      const queue = cutQueues.get(frame.cutId);
      if (queue) {
        Queue.offerUnsafe(queue, frame);
      }
    },
    onMessage(listener) {
      inboundListeners.add(listener as (message: ClientMessage) => void);
      return () => inboundListeners.delete(listener as (message: ClientMessage) => void);
    },
    get status(): TransportStatus {
      return disposed ? "closed" : "open";
    },
    get lastWatermark() {
      return serverWatermark;
    },
  };

  const handlersLayer = IvmRpcGroup.toLayer({
    "uivm.subscribe": ({ cutId, view, params, paramEpoch }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<DeltaFrame, Cause.Done>();
          const previous = cutQueues.get(cutId);
          if (previous) Queue.endUnsafe(previous);
          cutQueues.set(cutId, queue);
          dispatchInbound({
            type: "subscribe",
            cutId,
            view,
            params: params as Record<string, readonly unknown[]>,
            ...(paramEpoch !== undefined ? { paramEpoch } : {}),
          });
          return Stream.fromQueue(queue).pipe(
            Stream.ensuring(
              Effect.sync(() => {
                if (cutQueues.get(cutId) === queue) {
                  cutQueues.delete(cutId);
                  dispatchInbound({ type: "unsubscribe", cutId });
                }
              }),
            ),
          );
        }),
      ) as any,
    "uivm.updateParams": ({ cutId, params, paramEpoch }) =>
      Effect.sync(() => {
        dispatchInbound({
          type: "updateParams",
          cutId,
          params: params as Record<string, readonly unknown[]>,
          ...(paramEpoch !== undefined ? { paramEpoch } : {}),
        });
      }),
    "uivm.unsubscribe": ({ cutId }) =>
      Effect.sync(() => {
        const queue = cutQueues.get(cutId);
        if (queue) {
          cutQueues.delete(cutId);
          Queue.endUnsafe(queue);
        }
        dispatchInbound({ type: "unsubscribe", cutId });
      }),
    "uivm.mutate": (payload) =>
      Effect.promise(
        () =>
          new Promise<DeltaFrame>((resolve, reject) => {
            if (disposed) {
              reject(new Error("RPC server bridge is disposed"));
              return;
            }
            pendingAcks.set(ackKey(payload.clientSeq, payload.clientId), { resolve, reject });
            dispatchInbound({
              type: "mutate",
              clientSeq: payload.clientSeq,
              ...(payload.clientId !== undefined ? { clientId: payload.clientId } : {}),
              table: payload.table,
              op: payload.op,
              key: payload.key,
              ...(payload.row !== undefined ? { row: payload.row } : {}),
            });
          }),
      ) as any,
    "uivm.mutateBatch": (payload) =>
      Effect.promise(
        () =>
          new Promise<DeltaFrame>((resolve, reject) => {
            if (disposed) {
              reject(new Error("RPC server bridge is disposed"));
              return;
            }
            pendingAcks.set(ackKey(payload.clientSeq, payload.clientId), { resolve, reject });
            dispatchInbound({
              type: "mutateBatch",
              clientSeq: payload.clientSeq,
              ...(payload.clientId !== undefined ? { clientId: payload.clientId } : {}),
              ops: payload.ops.map((op) => ({
                table: op.table,
                op: op.op,
                key: op.key,
                ...(op.row !== undefined ? { row: op.row } : {}),
              })),
            });
          }),
      ) as any,
  });

  return {
    serverTransport,
    handlersLayer,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const queue of cutQueues.values()) Queue.endUnsafe(queue);
      cutQueues.clear();
      for (const pending of pendingAcks.values()) {
        pending.reject(new Error("RPC server bridge disposed"));
      }
      pendingAcks.clear();
      inboundListeners.clear();
    },
  };
}

export interface RpcClientTransport extends Transport {
  readonly status: TransportStatus;
  readonly lastWatermark: bigint | undefined;
  /** Interrupt all active cut stream fibers and detach listeners. */
  close(): Promise<void>;
}

/**
 * Wraps any Effect `RpcClient<IvmRpcs>` (backed by WebSocket, HTTP/NDJSON,
 * Web Worker, or `RpcTest.makeClient`) as a standard `@doeixd/uivm` `Transport`.
 */
export function createTransportFromRpcClient(
  rpcClient: IvmRpcClient,
  options?: { readonly onError?: (error: unknown) => void },
): RpcClientTransport {
  const listeners = new Set<(message: ServerMessage) => void>();
  const cutFibers = new Map<string, Fiber.Fiber<void, unknown>>();
  let status: TransportStatus = "open";
  let lastWatermark: bigint | undefined;
  let closed = false;

  const emitFrame = (frame: DeltaFrame) => {
    if (closed) return;
    if (lastWatermark === undefined || frame.watermark > lastWatermark) {
      lastWatermark = frame.watermark;
    }
    const msg: ServerMessage = { type: "frame", frame };
    for (const listener of [...listeners]) listener(msg);
  };

  return {
    send(message) {
      if (closed) return;
      const msg = message as ClientMessage;
      if (msg.type === "subscribe") {
        const prev = cutFibers.get(msg.cutId);
        if (prev) {
          cutFibers.delete(msg.cutId);
          void Effect.runPromise(Fiber.interrupt(prev)).catch(() => {});
        }
        const stream = rpcClient["uivm.subscribe"]({
          cutId: msg.cutId,
          view: msg.view,
          params: msg.params as Record<string, Array<unknown>>,
          ...(msg.paramEpoch !== undefined ? { paramEpoch: msg.paramEpoch } : {}),
        }) as unknown as Stream.Stream<DeltaFrame, unknown>;
        const fiber = Effect.runFork(
          Stream.runForEach(stream, (frame) => Effect.sync(() => emitFrame(frame))).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                if (!closed) options?.onError?.(cause);
              }),
            ),
          ),
        );
        cutFibers.set(msg.cutId, fiber);
        return;
      }
      if (msg.type === "updateParams") {
        void Effect.runPromise(
          rpcClient["uivm.updateParams"]({
            cutId: msg.cutId,
            params: msg.params as Record<string, Array<unknown>>,
            ...(msg.paramEpoch !== undefined ? { paramEpoch: msg.paramEpoch } : {}),
          }) as unknown as Effect.Effect<void, unknown>,
        ).catch((error) => {
          if (!closed) options?.onError?.(error);
        });
        return;
      }
      if (msg.type === "unsubscribe") {
        const fiber = cutFibers.get(msg.cutId);
        if (fiber) {
          cutFibers.delete(msg.cutId);
          void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
        }
        void Effect.runPromise(
          rpcClient["uivm.unsubscribe"]({ cutId: msg.cutId }) as unknown as Effect.Effect<
            void,
            unknown
          >,
        ).catch((error) => {
          if (!closed) options?.onError?.(error);
        });
        return;
      }
      if (msg.type === "mutate") {
        void Effect.runPromise(
          rpcClient["uivm.mutate"]({
            clientSeq: msg.clientSeq,
            ...(msg.clientId !== undefined ? { clientId: msg.clientId } : {}),
            table: msg.table,
            op: msg.op,
            key: msg.key,
            ...(msg.row !== undefined ? { row: msg.row } : {}),
          }) as unknown as Effect.Effect<DeltaFrame, unknown>,
        )
          .then((ackFrame) => emitFrame(ackFrame))
          .catch((error) => {
            if (!closed) options?.onError?.(error);
          });
        return;
      }
      if (msg.type === "mutateBatch") {
        void Effect.runPromise(
          rpcClient["uivm.mutateBatch"]({
            clientSeq: msg.clientSeq,
            ...(msg.clientId !== undefined ? { clientId: msg.clientId } : {}),
            ops: msg.ops.map((op) => ({
              table: op.table,
              op: op.op,
              key: op.key,
              ...(op.row !== undefined ? { row: op.row } : {}),
            })),
          }) as unknown as Effect.Effect<DeltaFrame, unknown>,
        )
          .then((ackFrame) => emitFrame(ackFrame))
          .catch((error) => {
            if (!closed) options?.onError?.(error);
          });
      }
    },
    onMessage(listener) {
      listeners.add(listener as (message: ServerMessage) => void);
      return () => listeners.delete(listener as (message: ServerMessage) => void);
    },
    async close() {
      if (closed) return;
      closed = true;
      status = "closed";
      const fibers = [...cutFibers.values()];
      cutFibers.clear();
      listeners.clear();
      await Promise.all(
        fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {})),
      );
    },
    get status() {
      return status;
    },
    get lastWatermark() {
      return lastWatermark;
    },
  };
}
