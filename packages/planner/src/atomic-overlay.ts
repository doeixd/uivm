import { addFields, type AtomicStep, type AtomicOperation } from "./atomic.js";
import { createManualCollection, type CollectionChange, type ManualCollection } from "./collections.js";
import type { Collection } from "@tanstack/db";

interface Binding {
  cutId: string;
  table: string;
  has(key: string): boolean;
  refresh(keys: Set<string>, notify: boolean): void;
  ready(): boolean;
}
interface Overlay {
  steps: AtomicStep[];
  /** Holds only the confirmed sources on which this operation was previewed. */
  cuts: Set<string>;
}

/** Confirmed mirrors remain the only source for persistence and projection reuse.
 * Only tables explicitly declaring atomic fields pay for an optimistic layer.
 * The query runs over this layer so filters, ordering and client aggregates re-evaluate. */
export class AtomicOverlays {
  mixed = false;
  authority: string | undefined;
  readonly #bindings = new Set<Binding>();
  readonly #pending = new Map<string, Overlay>();
  readonly #operations = new Map<string, AtomicOperation>();
  readonly displays = new WeakMap<Collection<any, string>, Collection<any, string>>();

  bind(cutId: string, source: ManualCollection, id: string, ready: () => boolean, refresh: (keys: Set<string>) => void) {
    const table = source.meta.name;
    const display = createManualCollection(source.meta, { id: id + ":atomic", withSchema: false });
    this.displays.set(source.collection, display.collection);
    const binding: Binding = {
      cutId, table, ready,
      has: key => source.collection.has(key),
      refresh: (keys, notify) => {
        const changes: CollectionChange[] = [];
        for (const key of keys) {
          const existing = source.collection.get(key);
          const present = display.collection.has(key);
          if (!existing) {
            if (present) changes.push({ type: "delete", key });
            continue;
          }
          let row: Record<string, unknown> = existing;
          for (const op of this.#pending.values()) if (op.cuts.has(cutId)) {
            for (const step of op.steps) if (step.table === table && step.key === key) {
              row = addFields(row, step.changes, source.meta.atomic) ?? row;
            }
          }
          changes.push({ type: present ? "update" : "insert", key, value: row });
        }
        display.apply(changes);
        if (notify) refresh(keys);
      },
    };
    this.#bindings.add(binding);
    const sub = source.collection.subscribeChanges(changes => {
      binding.refresh(new Set(changes.map(c => String(c.key))), false);
    }, { includeInitialState: true });
    const cleanup = source.cleanup;
    source.cleanup = () => {
      this.#bindings.delete(binding);
      for (const [seq, op] of this.#pending) {
        op.cuts.delete(cutId);
        if (!op.cuts.size) this.#pending.delete(seq);
      }
      sub.unsubscribe();
      display.cleanup();
      cleanup();
    };
  }

  // After the receipt arrives some cuts may still be waiting for their
  // inclusion frames. Do not offer another cut's old base in that interval.
  hasTable(table: string) {
    for (const op of this.#pending.values()) if (op.steps.some(s => s.table === table)) return true;
    return false;
  }
  has(cutId: string, table: string, key: string) {
    for (const op of this.#pending.values()) if (op.cuts.has(cutId) &&
      op.steps.some(s => s.table === table && s.key === key)) return true;
    return false;
  }
  #refresh(steps: AtomicStep[], cuts: Set<string>) {
    for (const b of this.#bindings) if (cuts.has(b.cutId)) {
      const keys = new Set(steps.filter(s => b.table === s.table && b.has(s.key)).map(s => s.key));
      if (keys.size) b.refresh(keys, true);
    }
  }
  record(operationId: string, affectedRows: number, state: AtomicOperation["state"]) {
    const createdAt = Number(operationId.slice(0, 13));
    this.#operations.set(operationId, {
      operationId, createdAt, affectedRows, state,
      expiresAt: createdAt + 300_000, retryable: state === "pending" || state === "uncertain",
    });
    if (this.#operations.size > 128) {
      for (const [id, entry] of this.#operations) if (entry.state !== "pending") {
        this.#operations.delete(id);
        break;
      }
    }
  }
  inspect(online: boolean): AtomicOperation[] {
    const now = Date.now();
    return Array.from(this.#operations.values(), op => ({
      ...op, retryable: online && !!this.authority && op.retryable && op.expiresAt >= now,
    }));
  }
  begin(seq: string, steps: AtomicStep[]) {
    const cuts = new Set<string>();
    for (const b of this.#bindings) if (b.ready() &&
      steps.some(s => b.table === s.table && b.has(s.key))) cuts.add(b.cutId);
    if (!cuts.size) return;
    this.#pending.set(seq, { steps, cuts });
    this.#refresh(steps, cuts);
  }
  included(seq: string, cutId: string) {
    const op = this.#pending.get(seq);
    if (!op?.cuts.delete(cutId)) return;
    if (!op.cuts.size) this.#pending.delete(seq);
    return () => this.#refresh(op.steps, new Set([cutId]));
  }
  settle(seq: string, awaiting: readonly string[] = []) {
    const op = this.#pending.get(seq);
    if (!op) return;
    const released = new Set([...op.cuts].filter(id => !awaiting.includes(id)));
    for (const id of released) op.cuts.delete(id);
    if (!op.cuts.size) this.#pending.delete(seq);
    this.#refresh(op.steps, released);
  }
  clear(reset = false) {
    if (reset) this.#operations.clear();
    for (const seq of this.#pending.keys()) this.settle(seq);
    this.authority = undefined;
  }
}
