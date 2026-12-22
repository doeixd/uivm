/**
 * Multi-instance server fan-out bridges for horizontal scaling (`createServer({ pubsub })`):
 * - Zero runtime dependencies (structural interfaces for `pg` LISTEN/NOTIFY and Redis Pub/Sub)
 * - Automatic `nodeId` echo suppression so a server never re-applies its own writes
 */

export interface PubSubMutationOp {
  readonly table: string;
  readonly op: "insert" | "update" | "delete";
  readonly key: string;
  readonly row?: Record<string, unknown>;
}

export interface IvmPubSubEvent {
  readonly nodeId: string;
  readonly ops: readonly PubSubMutationOp[];
}

export interface IvmPubSubBridge {
  publish(event: IvmPubSubEvent): void | Promise<void>;
  subscribe(handler: (event: IvmPubSubEvent) => void): () => void;
  close?(): void;
}

/**
 * Zero-dependency in-process pub/sub hub connecting multiple `IvmServer` instances
 * (useful for worker fan-out, multi-server integration tests, and local clusters).
 */
export function createMemoryPubSub(): IvmPubSubBridge {
  const listeners = new Set<(event: IvmPubSubEvent) => void>();
  return {
    publish(event) {
      const cloned = structuredClone(event) as IvmPubSubEvent;
      for (const listener of [...listeners]) {
        try {
          listener(cloned);
        } catch {
          /* ignore subscriber errors */
        }
      }
    },
    subscribe(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    close() {
      listeners.clear();
    },
  };
}

export interface PostgresPubSubClientLike {
  query(sql: string, params?: readonly unknown[]): Promise<unknown>;
  on(event: "notification", listener: (msg: { readonly channel?: string; readonly payload?: string }) => void): void;
  off?(event: "notification", listener: (msg: { readonly channel?: string; readonly payload?: string }) => void): void;
  removeListener?(event: "notification", listener: (msg: { readonly channel?: string; readonly payload?: string }) => void): void;
}

/**
 * Structural Postgres `LISTEN / NOTIFY` pub/sub bridge (compatible with `pg` `Client`).
 * Uses parameterized `pg_notify($1, $2)` so channel names and payloads are SQL-injection safe.
 */
export function createPostgresPubSub(
  client: PostgresPubSubClientLike,
  options?: { readonly channel?: string },
): IvmPubSubBridge {
  const channel = options?.channel ?? "uivm_events";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(channel)) {
    throw new Error(`Invalid Postgres NOTIFY channel "${channel}"`);
  }
  const listeners = new Set<(event: IvmPubSubEvent) => void>();
  let listening = false;

  const onNotification = (msg: { readonly channel?: string; readonly payload?: string }) => {
    if (msg.channel !== channel || !msg.payload) return;
    try {
      const parsed = JSON.parse(msg.payload) as IvmPubSubEvent;
      if (parsed && typeof parsed.nodeId === "string" && Array.isArray(parsed.ops)) {
        for (const l of [...listeners]) l(parsed);
      }
    } catch {
      /* ignore malformed notification */
    }
  };

  return {
    async publish(event) {
      await client.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify(event)]);
    },
    subscribe(handler) {
      listeners.add(handler);
      if (!listening) {
        listening = true;
        client.on("notification", onNotification);
        void client.query(`LISTEN ${channel}`).catch(() => {});
      }
      return () => {
        listeners.delete(handler);
      };
    },
    close() {
      listeners.clear();
      if (listening) {
        listening = false;
        client.off?.("notification", onNotification);
        client.removeListener?.("notification", onNotification);
        void client.query(`UNLISTEN ${channel}`).catch(() => {});
      }
    },
  };
}

export interface RedisPublisherLike {
  publish(channel: string, message: string): Promise<unknown> | unknown;
}

export interface RedisSubscriberLike {
  subscribe(channel: string, listener?: (message: string, ch?: string) => void): Promise<unknown> | unknown;
  unsubscribe?(channel: string): Promise<unknown> | unknown;
  on?(event: "message", listener: (channel: string, message: string) => void): void;
  off?(event: "message", listener: (channel: string, message: string) => void): void;
}

/**
 * Structural Redis Pub/Sub bridge (compatible with both `ioredis` and `node-redis`).
 */
export function createRedisPubSub(
  pubClient: RedisPublisherLike,
  subClient: RedisSubscriberLike,
  options?: { readonly channel?: string },
): IvmPubSubBridge {
  const channel = options?.channel ?? "uivm:events";
  const listeners = new Set<(event: IvmPubSubEvent) => void>();
  let subscribed = false;

  const deliver = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as IvmPubSubEvent;
      if (parsed && typeof parsed.nodeId === "string" && Array.isArray(parsed.ops)) {
        for (const l of [...listeners]) l(parsed);
      }
    } catch {
      /* ignore malformed payload */
    }
  };

  const onIoRedisMessage = (ch: string, message: string) => {
    if (ch === channel) deliver(message);
  };

  return {
    async publish(event) {
      await pubClient.publish(channel, JSON.stringify(event));
    },
    subscribe(handler) {
      listeners.add(handler);
      if (!subscribed) {
        subscribed = true;
        if (typeof subClient.on === "function") {
          subClient.on("message", onIoRedisMessage);
          void Promise.resolve(subClient.subscribe(channel)).catch(() => {});
        } else {
          void Promise.resolve(subClient.subscribe(channel, (msg) => deliver(msg))).catch(() => {});
        }
      }
      return () => {
        listeners.delete(handler);
      };
    },
    close() {
      listeners.clear();
      if (subscribed) {
        subscribed = false;
        subClient.off?.("message", onIoRedisMessage);
        void Promise.resolve(subClient.unsubscribe?.(channel)).catch(() => {});
      }
    },
  };
}
