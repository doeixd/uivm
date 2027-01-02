import { createLiveValue, type LiveValue } from "@doeixd/uivm-core";
import type { IvmClient } from "../client.js";

export interface IntentBase<T> {
  readonly version: number;
  readonly value: T;
}

export interface PendingIntent<I> {
  readonly operationId: string;
  readonly intent: I;
}

export interface IntentWrite<I> extends PendingIntent<I> {
  readonly key: string;
  readonly expectedVersion: number;
}

export interface IntentSnapshot<T, I> {
  readonly confirmed: IntentBase<T>;
  readonly value: T;
  readonly pending: readonly PendingIntent<I>[];
  readonly failures: readonly (IntentWrite<I> & { readonly error: unknown })[];
}

export interface IntentQueue<T, I> {
  /** Only pass authoritative snapshots. Never feed an optimistic mirror back into the queue. */
  confirm(key: string, base: IntentBase<T>): void;
  watch(key: string): LiveValue<IntentSnapshot<T, I> | undefined>;
  enqueue(key: string, intent: I): string;
  /** Explicitly resubmit a rejected draft as a new edit after any later edits. */
  retry(key: string, operationId: string): string;
  dismiss(key: string, operationId: string): void;
  /** Release an idle base. Pending writes and rejected drafts survive route teardown. */
  evict(key: string): boolean;
}

/**
 * Create once per client and entity type. Each key serializes writes independently.
 * Use an immutable, pure, total reducer. The write adapter (e.g. client.action(...).settled)
 * must enforce expectedVersion and return the authoritative post-write snapshot with the
 * echoed operation ID. Reject only definitive failures. Resolve uncertain delivery with
 * the server before settling the adapter, especially for non-idempotent operations.
 */
export function createIntentQueue<T, I>(
  client: Pick<IvmClient, "onDispose" | "subscribeEvents">,
  options: {
    apply(value: T, intent: I, operationId: string): T;
    write(request: IntentWrite<I>): PromiseLike<IntentBase<T> & { readonly operationId: string }>;
  },
): IntentQueue<T, I> {
  type Snapshot = IntentSnapshot<T, I>;
  type Entry = { snapshot: Snapshot; frame?: IntentBase<T> };
  const entries = new Map<string, Entry>();
  const observers = new Map<string, Set<(snapshot: Snapshot | undefined) => void>>();
  let disposed = false;

  function notify(key: string) {
    observers.get(key)?.forEach(listener => {
      try { listener(entries.get(key)?.snapshot); } catch { /* Observers cannot interrupt a write. */ }
    });
  }

  function clear() {
    entries.clear();
    for (const key of [...observers.keys()]) notify(key);
  }

  const stop = client.subscribeEvents(event => {
    if (event.type === "session:reset") clear();
  });
  client.onDispose(() => {
    disposed = true;
    stop();
    clear();
    observers.clear();
  });

  async function send(key: string, entry: Entry) {
    if (entries.get(key) !== entry) return;
    const { confirmed, pending } = entry.snapshot;
    const request = { ...pending[0]!, key, expectedVersion: confirmed.version };
    let base = confirmed;
    let failure;
    try {
      const ack = await options.write(request);
      if (ack.operationId !== request.operationId || !Number.isSafeInteger(ack.version) ||
          ack.version <= confirmed.version) {
        throw new Error("Invalid intent acknowledgment");
      }
      base = { value: ack.value, version: ack.version };
    } catch (error) {
      failure = { ...request, error };
    }
    // A reset may have installed a new entity with the same key.
    if (entries.get(key) !== entry) return;
    if (entry.frame && entry.frame.version > base.version) base = entry.frame;
    entry.frame = undefined;
    const { pending: [, ...rest], failures } = entry.snapshot;
    entry.snapshot = {
      confirmed: base,
      value: rest.reduce((value, op) => options.apply(value, op.intent, op.operationId), base.value),
      pending: rest,
      failures: failure ? [...failures, failure] : failures,
    };
    notify(key);
    if (rest.length) void send(key, entry);
  }

  function submit(key: string, intent: I, replacing?: string) {
    const entry = entries.get(key);
    if (!entry) throw new Error("Confirm the entity before submitting edits");
    const { confirmed, value, pending, failures } = entry.snapshot;
    const operationId = crypto.randomUUID();
    entry.snapshot = {
      confirmed,
      value: options.apply(value, intent, operationId),
      pending: [...pending, { intent, operationId }],
      failures: replacing ? failures.filter(f => f.operationId !== replacing) : failures,
    };
    notify(key);
    if (!pending.length) void send(key, entry);
    return operationId;
  }

  return {
    confirm(key, base) {
      if (disposed) throw new Error("Disposed intent queue");
      if (!Number.isSafeInteger(base.version)) throw new RangeError("Invalid entity version");
      const entry = entries.get(key);
      if (entry) {
        if (base.version <= (entry.frame ?? entry.snapshot.confirmed).version) return;
        // An echo may already include the in-flight increment or insert. Fold it in
        // only after its acknowledgment so the preview never applies that edit twice.
        if (entry.snapshot.pending.length) {
          entry.frame = base;
          return;
        }
        entry.snapshot = { ...entry.snapshot, confirmed: base, value: base.value };
      } else {
        entries.set(key, { snapshot: { confirmed: base, value: base.value, pending: [], failures: [] } });
      }
      notify(key);
    },
    watch(key) {
      return createLiveValue(() => entries.get(key)?.snapshot, listener => {
        if (disposed) return () => {};
        const set = observers.get(key) ?? new Set<(snapshot: Snapshot | undefined) => void>();
        observers.set(key, set);
        set.add(listener);
        return () => {
          set.delete(listener);
          if (!set.size && observers.get(key) === set) observers.delete(key);
        };
      });
    },
    enqueue: (key, intent) => submit(key, intent),
    retry(key, operationId) {
      const draft = entries.get(key)?.snapshot.failures.find(f => f.operationId === operationId);
      if (!draft) throw new Error("Unknown rejected intent");
      return submit(key, draft.intent, operationId);
    },
    dismiss(key, operationId) {
      const entry = entries.get(key);
      if (!entry) return;
      const failures = entry.snapshot.failures.filter(f => f.operationId !== operationId);
      if (failures.length === entry.snapshot.failures.length) return;
      entry.snapshot = { ...entry.snapshot, failures };
      notify(key);
    },
    evict(key) {
      const snapshot = entries.get(key)?.snapshot;
      if (!snapshot || snapshot.failures.length || snapshot.pending.length) return false;
      entries.delete(key);
      notify(key);
      return true;
    },
  };
}
