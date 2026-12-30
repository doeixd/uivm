import type { ClientMessage, ServerMessage, Transport, TransportStatus } from "../transport.js";
import { createPostFailureFrame } from "../transport-internal.js";
import type { LatencyController } from "./latency.js";
import { wrapTransport, type WrappedTransport } from "./wrap.js";

export interface DelayTransportOptions {
  /** Lane key (static string or derived per outbound message). Defaults to the scheduler's default lane. */
  readonly lane?: string | ((message: ClientMessage | ServerMessage) => string | undefined);
  /** Predicate returning `true` for messages that bypass artificial delay (e.g. delay-control actions). */
  readonly bypass?: (message: ClientMessage | ServerMessage) => boolean;
}

export interface DelayTransportCapabilities {
  /** Cancel all pending delayed outbound sends belonging to this transport. Returns cancelled count. */
  dropPending(reason?: unknown): number;
  /** Signals when an outer offline queue owns replay of interrupted writes. */
  setOfflineReplay(enabled: boolean): void;
  /** Toggle simulated connectivity; disconnecting drops pending sends and notifies status listeners. */
  setConnected(connected: boolean): void;
  /** Resolves once all currently scheduled outbound sends for this transport have settled. */
  idle(): Promise<void>;
  /** Cancel pending sends on session reset and settle failed mutations/actions via synthetic failure frames. */
  resetSession(): void;
  /** Subscribe to transport status changes (merging inner status with `setConnected`). */
  onStatusChange(listener: (status: TransportStatus) => void): () => void;
}

type StatusObservableInner = Transport & {
  onStatusChange?: (listener: (status: TransportStatus) => void) => () => void;
  resetSession?: () => void;
};

interface PendingSendEntry {
  readonly message: ClientMessage | ServerMessage;
  readonly ac: AbortController;
  readonly promise: Promise<void>;
  settleOnCancel: boolean;
  settled: boolean;
}

const isNonIdempotentAction = (msg: ClientMessage | ServerMessage): boolean =>
  msg !== null &&
  typeof msg === "object" &&
  (msg as { type?: unknown }).type === "action" &&
  (msg as { idempotent?: unknown }).idempotent !== true;

/**
 * Client-to-server send delay stage backed by a `LatencyController`.
 *
 * Preserves arrival-deadline FIFO ordering, supports dynamic delay changes without
 * overtaking, simulates disconnects via `setConnected()`, and cleanly cancels & settles
 * pending mutations/actions on `resetSession()`.
 */
export function delayTransport(
  latency: LatencyController,
  options: DelayTransportOptions = {},
): <T extends Transport>(inner: T) => WrappedTransport<T, DelayTransportCapabilities> {
  const staticLane = typeof options.lane === "string" ? options.lane : undefined;

  return <T extends Transport>(inner: T): WrappedTransport<T, DelayTransportCapabilities> => {
    const innerObs = inner as unknown as StatusObservableInner;
    const statusListeners = new Set<(status: TransportStatus) => void>();
    const pendingSends = new Set<PendingSendEntry>();
    let connected = true;
    let lastNotifiedStatus: TransportStatus | undefined;

    const resolveStatus = (closed: boolean): TransportStatus =>
      closed ? "closed" : connected ? (inner.status ?? "open") : "reconnecting";

    const notifyStatus = (closed: boolean) => {
      const next = resolveStatus(closed);
      if (next === lastNotifiedStatus) return;
      lastNotifiedStatus = next;
      for (const listener of [...statusListeners]) {
        try {
          listener(next);
        } catch {
          /* ignore */
        }
      }
    };

    let offlineReplay = false;

    return wrapTransport(inner, (ctx) => {
      const cancelEntries = (
        reason: unknown,
        mode: "silent" | "disconnect" | "reset",
      ): number => {
        if (pendingSends.size === 0) return 0;
        const snapshot = [...pendingSends];
        // Abort dispatch is synchronous and may pump the next due task.
        // Mark the entire batch first so no later send crosses this boundary.
        for (const entry of snapshot) {
          entry.settled = true;
          pendingSends.delete(entry);
          entry.settleOnCancel =
            mode === "reset" ||
            (mode === "disconnect" && (!offlineReplay || isNonIdempotentAction(entry.message)));
        }
        for (const entry of snapshot) {
          if (mode !== "silent" && entry.message.type === "unsubscribe") {
            // Cleanup must cross a cache reset even when normal sends were delayed.
            try { inner.send(entry.message); } catch { /* already disconnected */ }
          }
        }
        for (const entry of snapshot) entry.ac.abort(reason);
        return snapshot.length;
      };

      const dropPending = (reason?: unknown): number =>
        cancelEntries(reason ?? new Error("Pending delayed sends dropped"), "silent");

      const onDisconnect = () => {
        // Give the outer offline queue first chance to retain unacked writes.
        notifyStatus(false);
        cancelEntries(new Error("Transport disconnected before delayed send completed"), "disconnect");
      };

      const unsubInnerStatus = innerObs.onStatusChange?.((status) => {
        if (status !== "open") onDisconnect();
        else notifyStatus(false);
      });

      const setConnected = (nextConnected: boolean): void => {
        if (ctx.isClosed() || connected === nextConnected) return;
        connected = nextConnected;
        if (!connected) onDisconnect();
        else notifyStatus(false);
      };

      const resetSession = (): void => {
        if (ctx.isClosed()) return;
        cancelEntries(new Error("Session reset before delayed send completed"), "reset");
        innerObs.resetSession?.();
      };

      const idle = async (): Promise<void> => {
        while (pendingSends.size > 0) {
          const snapshot = [...pendingSends].map((e) => e.promise);
          await Promise.allSettled(snapshot);
        }
      };

      return {
        send(message, forward) {
          if (ctx.isClosed()) return;
          if (!connected || inner.status === "closed" || inner.status === "reconnecting" || inner.status === "error") {
            if (message.type === "unsubscribe") forward(message);
            else if (!offlineReplay || isNonIdempotentAction(message)) {
              const failure = createPostFailureFrame(message, new Error("Transport disconnected"), inner.lastWatermark ?? 0n);
              if (failure) ctx.emitInbound(failure);
            }
            return;
          }
          if (options.bypass?.(message)) {
            forward(message);
            return;
          }
          const lane =
            typeof options.lane === "function" ? options.lane(message) : staticLane;
          const ac = new AbortController();
          const entry: PendingSendEntry = {
            message,
            ac,
            promise: Promise.resolve(),
            settleOnCancel: true,
            settled: false,
          };
          pendingSends.add(entry);
          const scheduled = latency
            .schedule(
              () => {
                if (entry.settled) throw new Error("Delayed send cancelled");
                entry.settled = true;
                pendingSends.delete(entry);
                if (!connected || ctx.isClosed()) return;
                forward(message);
              },
              {
                ...(lane !== undefined ? { lane } : {}),
                signal: ac.signal,
              },
            )
            .catch((err) => {
              entry.settled = true;
              pendingSends.delete(entry);
              if (ctx.isClosed() || !entry.settleOnCancel) return;
              const failFrame = createPostFailureFrame(
                message,
                err,
                inner.lastWatermark ?? 0n,
              );
              if (failFrame) ctx.emitInbound(failFrame);
            });
          (entry as { promise: Promise<void> }).promise = scheduled;
        },

        receive(message, forward) {
          if (ctx.isClosed()) return;
          if (!connected && message?.frame?.cutId !== "@ack" && message?.frame?.cutId !== "@action") return;
          forward(message);
        },

        getStatus: () => resolveStatus(ctx.isClosed()),

        close() {
          cancelEntries(new Error("Transport closed"), "silent");
          unsubInnerStatus?.();
          notifyStatus(true);
          statusListeners.clear();
        },

        capabilities: {
          dropPending,
          setOfflineReplay(enabled: boolean) { offlineReplay = enabled; },
          setConnected,
          idle,
          resetSession,
          onStatusChange(listener: (status: TransportStatus) => void) {
            if (ctx.isClosed()) return () => {};
            statusListeners.add(listener);
            return () => statusListeners.delete(listener);
          },
        },
      };
    });
  };
}
