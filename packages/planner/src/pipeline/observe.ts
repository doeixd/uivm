import type { ClientMessage, ServerMessage, Transport } from "../transport.js";
import { getTransportRouting } from "../transport-internal.js";
import { wrapTransport, type WrappedTransport } from "./wrap.js";

export type TransportObservation =
  | {
      readonly direction: "send";
      readonly message: ClientMessage | ServerMessage;
      readonly connId?: string;
    }
  | {
      readonly direction: "receive";
      readonly message: any;
      readonly connId?: string;
      readonly session?: unknown;
    }
  | {
      readonly direction: "close";
    };

export type TransportObserver =
  | ((event: TransportObservation) => void)
  | {
      readonly onSend?: (
        message: ClientMessage | ServerMessage,
        meta?: { readonly connId?: string },
      ) => void;
      readonly onReceive?: (
        message: any,
        meta?: { readonly connId?: string; readonly session?: unknown },
      ) => void;
      readonly onClose?: () => void;
    };

const safeCall = (fn: () => unknown) => {
  try {
    const result = fn();
    if (result != null) void Promise.resolve(result).catch(() => {});
  } catch {
    /* isolated read-only observer: never break transport delivery */
  }
};

/**
 * Isolated read-only observer stage for `pipeTransport(...)`.
 * Any exception thrown by the observer is swallowed so delivery is never disrupted.
 */
export function observeTransport(
  observer: TransportObserver,
): <T extends Transport>(inner: T) => WrappedTransport<T> {
  const isFn = typeof observer === "function";

  return <T extends Transport>(inner: T): WrappedTransport<T> => {
    const innerRouting = getTransportRouting(inner);
    return wrapTransport(inner, {
      send(message, forward) {
        safeCall(() => {
          if (isFn) return observer({ direction: "send", message });
          return observer.onSend?.(message);
        });
        forward(message);
      },
      sendTo(connId, message, forward) {
        safeCall(() => {
          const meta = connId !== undefined ? { connId } : undefined;
          if (isFn) {
            return observer({
              direction: "send",
              message,
              ...(connId !== undefined ? { connId } : {}),
            });
          } else {
            return observer.onSend?.(message, meta);
          }
        });
        forward(connId, message);
      },
      receive(message, forward) {
        safeCall(() => {
          const connId = innerRouting?.getCurrentConnId();
          const session = innerRouting?.getCurrentSession?.();
          if (isFn) {
            return observer({
              direction: "receive",
              message,
              ...(connId !== undefined ? { connId } : {}),
              ...(session !== undefined ? { session } : {}),
            });
          } else {
            return observer.onReceive?.(message, {
              ...(connId !== undefined ? { connId } : {}),
              ...(session !== undefined ? { session } : {}),
            });
          }
        });
        forward(message);
      },
      close() {
        safeCall(() => {
          if (isFn) return observer({ direction: "close" });
          return observer.onClose?.();
        });
      },
    });
  };
}
