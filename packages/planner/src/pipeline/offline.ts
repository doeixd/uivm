import {
  createOfflineTransport,
  type OfflineTransport,
  type OfflineTransportOptions,
} from "../sync.js";
import type { Transport } from "../transport.js";
import { forwardTransportCapabilities } from "./wrap.js";

export interface OfflineStageOptions extends OfflineTransportOptions {
  /** Whether calling `close()` on the piped transport also closes the inner transport. Defaults to `true`. */
  readonly closeInner?: boolean;
}

export type OfflineStageTransport<T extends Transport> = Omit<T, keyof OfflineTransport> &
  OfflineTransport;

/**
 * Curried `TransportStage` wrapping `createOfflineTransport` while forwarding
 * all underlying transport capabilities (e.g. `connId`, `reconnect`, `dropPending`,
 * `setConnected`, `idle`, `resetSession`) cleanly.
 */
export function offline(
  options: OfflineStageOptions = {},
): <T extends Transport>(inner: T) => OfflineStageTransport<T> {
  const { closeInner = true, ...offlineOptions } = options;

  return <T extends Transport>(inner: T): OfflineStageTransport<T> => {
    const wrapped = createOfflineTransport(inner as any, offlineOptions);
    const originalClose = wrapped.close.bind(wrapped);
    let closed = false;

    const stageKeys = new Set<PropertyKey>(Reflect.ownKeys(wrapped));
    forwardTransportCapabilities(wrapped, inner, stageKeys);

    wrapped.close = () => {
      if (closed) return;
      closed = true;
      try {
        originalClose();
      } finally {
        if (closeInner) {
          (inner as { close?: () => void }).close?.();
        }
      }
    };

    return wrapped as OfflineStageTransport<T>;
  };
}
