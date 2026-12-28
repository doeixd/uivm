/**
 * Reversible Undo/Redo History + Optimistic Remote-Edit Conflict Detection
 * over `@doeixd/uivm` transactions.
 */
import { createLiveValue, type LiveValue } from "@doeixd/uivm-core";
import type { IvmClient, TxResult } from "./client.js";
import type { Table } from "./query.js";

export interface UndoEntry {
  readonly label?: string;
  readonly table: Table<any, any, any> | string;
  readonly key: string;
  readonly before: Record<string, unknown> | undefined;
  readonly after: Record<string, unknown> | undefined;
  readonly recordedAt: number;
}

export interface ConflictNotice {
  readonly table: string;
  readonly key: string;
  readonly baseRow: Record<string, unknown>;
  readonly remoteRow: Record<string, unknown>;
}

export interface UndoHistoryOptions {
  /** Maximum undo stack depth. Defaults to `50`. */
  readonly maxDepth?: number;
  /** Optional callback fired when a tracked row is modified remotely while being edited. */
  readonly onConflict?: (notice: ConflictNotice) => void;
}

export interface UndoHistoryHandle {
  /** Record & execute a reversible insert. */
  insert<Row extends Record<string, unknown>>(
    table: Table<Row, any, any>,
    row: Row,
    label?: string,
  ): TxResult;
  /** Record & execute a reversible patch (automatically captures `before` snapshot). */
  patch<Row extends Record<string, unknown>>(
    table: Table<Row, any, any>,
    key: string,
    before: Row,
    partial: Partial<Row>,
    label?: string,
  ): TxResult;
  /** Record & execute a reversible delete (captures deleted row so `undo()` restores it!). */
  delete<Row extends Record<string, unknown>>(
    table: Table<Row, any, any>,
    key: string,
    before: Row,
    label?: string,
  ): TxResult;
  /** Manually push a reversible entry onto the undo stack. */
  record(entry: Omit<UndoEntry, "recordedAt">): void;
  /** Revert the most recent mutation (pushes onto redo stack). */
  undo(): TxResult | undefined;
  /** Re-apply the most recently undone mutation. */
  redo(): TxResult | undefined;
  /** Auto-tracked reactive flag: true when the undo stack is non-empty. */
  readonly canUndo: LiveValue<boolean>;
  /** Auto-tracked reactive flag: true when the redo stack is non-empty. */
  readonly canRedo: LiveValue<boolean>;
  /** Auto-tracked snapshot of the undo stack. */
  readonly undoStack: LiveValue<readonly UndoEntry[]>;
  /** Auto-tracked snapshot of the redo stack. */
  readonly redoStack: LiveValue<readonly UndoEntry[]>;
  /** Watch a row being edited and emit `onConflict` if its server version changes remotely. */
  trackEditing(
    table: string,
    key: string,
    baseRow: Record<string, unknown>,
    checkCurrentRow: () => Record<string, unknown> | undefined,
  ): () => void;
  subscribe(listener: () => void): () => void;
  clear(): void;
}

function applySnapshot(
  client: IvmClient,
  table: Table<any, any, any> | string,
  key: string,
  from: Record<string, unknown> | undefined,
  to: Record<string, unknown> | undefined,
): TxResult {
  if (to === undefined) {
    return client.tx.delete(table as any, key);
  }
  if (from === undefined) {
    return client.tx.insert(table as any, { ...to });
  }
  return client.tx.upsert(table as any, { ...to });
}

/**
 * Creates a bounded Undo/Redo stack + remote-edit conflict tracker over `IvmClient`.
 */
export function createUndoHistory(
  client: IvmClient,
  options: UndoHistoryOptions = {},
): UndoHistoryHandle {
  const maxDepth = Math.max(1, options.maxDepth ?? 50);
  const undoItems: UndoEntry[] = [];
  const redoItems: UndoEntry[] = [];
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const l of [...listeners]) l();
  };

  const pushEntry = (entry: Omit<UndoEntry, "recordedAt">) => {
    undoItems.push({ ...entry, recordedAt: Date.now() });
    if (undoItems.length > maxDepth) undoItems.shift();
    redoItems.length = 0;
    notify();
  };

  const step = (from: UndoEntry[], to: UndoEntry[], invert: boolean): TxResult | undefined => {
    const entry = from.pop();
    if (!entry) return undefined;
    to.push(entry);
    notify();
    return applySnapshot(
      client,
      entry.table,
      entry.key,
      invert ? entry.after : entry.before,
      invert ? entry.before : entry.after,
    );
  };

  const subRaw = (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const canUndo = createLiveValue<boolean>(
    () => undoItems.length > 0,
    (l) => subRaw(() => l(undoItems.length > 0)),
  );
  const canRedo = createLiveValue<boolean>(
    () => redoItems.length > 0,
    (l) => subRaw(() => l(redoItems.length > 0)),
  );
  const undoStack = createLiveValue<readonly UndoEntry[]>(
    () => [...undoItems],
    (l) => subRaw(() => l([...undoItems])),
  );
  const redoStack = createLiveValue<readonly UndoEntry[]>(
    () => [...redoItems],
    (l) => subRaw(() => l([...redoItems])),
  );

  return {
    insert(table, row, label) {
      pushEntry({ table, key: String(row.id ?? ""), before: undefined, after: { ...row }, ...(label ? { label } : {}) });
      return client.tx.insert(table, row);
    },
    patch(table, key, before, partial, label) {
      pushEntry({ table, key, before: { ...before }, after: { ...before, ...partial }, ...(label ? { label } : {}) });
      return client.tx.patch(table, key, partial);
    },
    delete(table, key, before, label) {
      pushEntry({ table, key, before: { ...before }, after: undefined, ...(label ? { label } : {}) });
      return client.tx.delete(table, key);
    },
    record: pushEntry,
    undo: () => step(undoItems, redoItems, true),
    redo: () => step(redoItems, undoItems, false),
    canUndo,
    canRedo,
    undoStack,
    redoStack,
    trackEditing(table, key, baseRow, checkCurrentRow) {
      const baseJson = JSON.stringify(baseRow);
      let notified = false;
      let stopped = false;
      const unsub = client.subscribeEvents((ev) => {
        if (notified || stopped || ev.type !== "cut:frame") return;
        queueMicrotask(() => {
          if (notified || stopped) return;
          const current = checkCurrentRow();
          if (!current) return;
          if (JSON.stringify(current) !== baseJson) {
            notified = true;
            options.onConflict?.({ table, key, baseRow, remoteRow: current });
          }
        });
      });
      return () => {
        stopped = true;
        unsub();
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear() {
      undoItems.length = 0;
      redoItems.length = 0;
      notify();
    },
  };
}
