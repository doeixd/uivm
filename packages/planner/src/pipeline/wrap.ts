import type {
  ClientMessage,
  ServerMessage,
  ServerTransportRouting,
  Transport,
  TransportStatus,
} from "../transport.js";
import { TRANSPORT_ROUTING, getTransportRouting } from "../transport-internal.js";

export interface WrapTransportContext {
  /** Deliver a synthetic inbound message directly to all listeners registered on the wrapped transport. */
  emitInbound(message: any): void;
  /** Whether `close()` has been called on the wrapped transport. */
  isClosed(): boolean;
}

export interface WrapTransportHooks<TExtra extends object = Record<never, never>> {
  /** Intercept outbound `send(message)`. Call `forward(message)` at most once to pass downstream. */
  readonly send?: (
    message: ClientMessage | ServerMessage,
    forward: (message: ClientMessage | ServerMessage) => void,
  ) => void;
  /** Intercept inbound messages before delivering to listeners. Call `forward(message)` at most once. */
  readonly receive?: (message: any, forward: (message: any) => void) => void;
  /** Intercept server-side `routing.sendTo(connId, message)`. Defaults to routing through `send` if provided. */
  readonly sendTo?: (
    connId: string | undefined,
    message: ServerMessage,
    forward: (connId: string | undefined, message: ServerMessage) => void,
  ) => void;
  /** Optional dynamic `status` getter override. */
  readonly getStatus?: () => TransportStatus | undefined;
  /** Optional dynamic `lastWatermark` getter override. */
  readonly getLastWatermark?: () => bigint | undefined;
  /** Optional idempotent cleanup hook invoked once when `close()` is called. */
  readonly close?: () => void;
  /** Whether calling `close()` also calls `inner.close?.()`. Defaults to `true`. */
  readonly closeInner?: boolean;
  /** Additional capabilities to attach onto the wrapped transport (preserved across further wraps). */
  readonly capabilities?: TExtra;
}

export type WrappedTransport<
  TInner extends Transport,
  TExtra extends object = Record<never, never>,
> = Omit<TInner, keyof TExtra | "close"> & TExtra & { close(): void };

const CORE_TRANSPORT_KEYS: ReadonlySet<PropertyKey> = new Set<PropertyKey>([
  "send",
  "onMessage",
  "status",
  "lastWatermark",
  "close",
  TRANSPORT_ROUTING,
]);

/**
 * Forward non-core own + prototype properties/getters/methods from `source` onto `target`
 * without collapsing live getters or losing `this` bindings.
 */
export function forwardTransportCapabilities(
  target: object,
  source: object,
  skipKeys: ReadonlySet<PropertyKey> = CORE_TRANSPORT_KEYS,
): void {
  const seen = new Set<PropertyKey>(skipKeys);
  let cursor: object | null = source;
  while (cursor && cursor !== Object.prototype) {
    for (const key of Reflect.ownKeys(cursor)) {
      if (seen.has(key) || key === "constructor") continue;
      seen.add(key);
      if (Object.prototype.hasOwnProperty.call(target, key)) continue;
      const desc = Object.getOwnPropertyDescriptor(cursor, key);
      if (!desc) continue;
      if (desc.get || desc.set) {
        Object.defineProperty(target, key, {
          enumerable: desc.enumerable,
          configurable: true,
          ...(desc.get ? { get: () => (source as Record<PropertyKey, unknown>)[key] } : {}),
          ...(desc.set
            ? {
                set: (value: unknown) => {
                  (source as Record<PropertyKey, unknown>)[key] = value;
                },
              }
            : {}),
        });
      } else if (typeof desc.value === "function") {
        Object.defineProperty(target, key, {
          enumerable: desc.enumerable,
          configurable: true,
          writable: true,
          value: (desc.value as (...args: unknown[]) => unknown).bind(source),
        });
      } else {
        Object.defineProperty(target, key, {
          enumerable: desc.enumerable,
          configurable: true,
          get: () => (source as Record<PropertyKey, unknown>)[key],
        });
      }
    }
    cursor = Object.getPrototypeOf(cursor);
  }
}

/**
 * Capability-preserving transport decorator.
 *
 * - Keeps `status` and `lastWatermark` live getters.
 * - Preserves `connId`, `onStatusChange`, `reconnect()`, and arbitrary extra capabilities via
 *   descriptor-aware forwarding.
 * - Enforces at-most-once `forward()` and idempotent `close()`.
 * - Preserves & decorates `TRANSPORT_ROUTING`, capturing and restoring `connId` and `session`
 *   synchronously around listener delivery even across async hops.
 */
export function wrapTransport<
  TInner extends Transport,
  TExtra extends object = Record<never, never>,
>(
  inner: TInner,
  hooksOrFactory:
    | WrapTransportHooks<TExtra>
    | ((ctx: WrapTransportContext) => WrapTransportHooks<TExtra>),
): WrappedTransport<TInner, TExtra> {
  const listeners = new Set<(message: any) => void>();
  const innerRouting = getTransportRouting(inner);
  let closed = false;
  let innerUnsub: (() => void) | undefined;

  let deliveryDepth = 0;
  let activeConnId: string | undefined;
  let activeSession: unknown;

  const deliverToListeners = (
    message: any,
    capturedConnId: string | undefined,
    capturedSession: unknown,
    hasRouting: boolean,
  ) => {
    if (closed) return;
    if (!hasRouting) {
      for (const listener of [...listeners]) listener(message);
      return;
    }
    const prevConn = activeConnId;
    const prevSession = activeSession;
    deliveryDepth += 1;
    activeConnId = capturedConnId;
    activeSession = capturedSession;
    try {
      for (const listener of [...listeners]) listener(message);
    } finally {
      activeConnId = prevConn;
      activeSession = prevSession;
      deliveryDepth -= 1;
    }
  };

  const ctx: WrapTransportContext = {
    emitInbound(message: any) {
      if (closed) return;
      deliverToListeners(message, undefined, undefined, false);
    },
    isClosed: () => closed,
  };

  const hooks: WrapTransportHooks<TExtra> =
    typeof hooksOrFactory === "function" ? hooksOrFactory(ctx) : hooksOrFactory;

  // Async hooks can retain forward across disconnects. Invalidate their
  // captured owner even when a new connection reuses the same ID.
  const owners = new Map<string, object>();
  const captureOwner = (id?: string) => {
    if (id === undefined) return;
    let owner = owners.get(id);
    if (!owner) owners.set(id, owner = {});
    return owner;
  };
  const detachOwners = innerRouting?.onConnectionClose(id => owners.delete(id));

  const detachInner = () => {
    if (!innerUnsub) return;
    const unsub = innerUnsub;
    innerUnsub = undefined;
    try {
      unsub();
    } catch {
      /* ignore */
    }
  };

  const ensureInnerSubscribed = () => {
    if (innerUnsub || closed) return;
    innerUnsub = inner.onMessage((message: any) => {
      if (closed) return;
      const hasRouting = innerRouting !== undefined;
      const capturedConnId = hasRouting ? innerRouting.getCurrentConnId() : undefined;
      const capturedSession = hasRouting ? innerRouting.getCurrentSession?.() : undefined;
      if (!hooks.receive) {
        deliverToListeners(message, capturedConnId, capturedSession, hasRouting);
        return;
      }
      let forwarded = false;
      const owner = captureOwner(capturedConnId);
      const forward = (nextMsg: any) => {
        if (forwarded || closed || (capturedConnId !== undefined && owners.get(capturedConnId) !== owner)) return;
        forwarded = true;
        deliverToListeners(nextMsg, capturedConnId, capturedSession, hasRouting);
      };
      hooks.receive(message, forward);
    });
  };

  const wrapped: Transport & { close(): void } = {
    send(message: ClientMessage | ServerMessage) {
      if (closed) return;
      if (!hooks.send) {
        inner.send(message);
        return;
      }
      let forwarded = false;
      const forward = (nextMsg: ClientMessage | ServerMessage) => {
        if (forwarded || closed) return;
        forwarded = true;
        inner.send(nextMsg);
      };
      hooks.send(message, forward);
    },
    onMessage(listener: (message: any) => void) {
      if (closed) return () => {};
      listeners.add(listener);
      ensureInnerSubscribed();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detachInner();
      };
    },
    get status(): TransportStatus | undefined {
      if (hooks.getStatus) return hooks.getStatus();
      return closed ? "closed" : inner.status;
    },
    get lastWatermark(): bigint | undefined {
      if (hooks.getLastWatermark) return hooks.getLastWatermark();
      return inner.lastWatermark;
    },
    close() {
      if (closed) return;
      closed = true;
      detachInner();
      detachOwners?.();
      owners.clear();
      listeners.clear();
      try {
        hooks.close?.();
      } finally {
        if (hooks.closeInner !== false) {
          (inner as { close?: () => void }).close?.();
        }
      }
    },
  };

  forwardTransportCapabilities(wrapped, inner);

  if (hooks.capabilities) {
    Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(hooks.capabilities));
  }

  if (innerRouting) {
    const decoratedRouting: ServerTransportRouting = {
      getCurrentConnId: () => (deliveryDepth > 0 ? activeConnId : innerRouting.getCurrentConnId()),
      getCurrentSession: () =>
        deliveryDepth > 0 ? activeSession : innerRouting.getCurrentSession?.(),
      sendTo(connId: string | undefined, message: ServerMessage) {
        if (closed) return;
        const owner = captureOwner(connId);
        const expired = () => connId !== undefined && owners.get(connId) !== owner;
        if (hooks.sendTo) {
          let forwarded = false;
          hooks.sendTo(connId, message, (nextConnId, nextMsg) => {
            if (forwarded || closed || expired()) return;
            forwarded = true;
            innerRouting.sendTo(nextConnId, nextMsg);
          });
          return;
        }
        if (hooks.send) {
          let forwarded = false;
          hooks.send(message, (nextMsg) => {
            if (forwarded || closed || expired()) return;
            forwarded = true;
            innerRouting.sendTo(connId, nextMsg as ServerMessage);
          });
          return;
        }
        innerRouting.sendTo(connId, message);
      },
      onConnectionClose: (listener) => innerRouting.onConnectionClose(listener),
      closeConnection: (connId) => innerRouting.closeConnection(connId),
    };
    Object.defineProperty(wrapped, TRANSPORT_ROUTING, {
      value: decoratedRouting,
      enumerable: false,
      configurable: true,
    });
  }

  return wrapped as unknown as WrappedTransport<TInner, TExtra>;
}
