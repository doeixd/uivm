import { AsyncResult, type Delta, type DeltaFrame } from "@doeixd/uivm-core";
import { canonicalParams } from "../canonical-params.js";
import type { RouteStorage, StoredRoute } from "../route-storage.js";
import type { Transport } from "../transport.js";
import { payloads } from "../warming-signals.js";
import { checkpoint, type CheckpointRow, RESUME_MARKER } from "./route-resume.js";
import { wrapTransport } from "./wrap.js";

export interface RouteResumeClientOptions {
  readonly views: readonly string[];
  readonly maxRows?: number;
  readonly maxBytes?: number;
  /** Hold an eligible subscription only while a storage read is in flight. Defaults to zero. */
  readonly waitForRestoreMs?: number;
  readonly onResume?: (view: string, reused: number, received: number) => void;
}

type Snapshot = {
  view: string;
  digest: string;
  sorted: readonly CheckpointRow[];
  expiresAt: number;
  bytes: number;
};
const routeKey = (view: string, paramsKey: string) => JSON.stringify([view, paramsKey]);
const isMarker = (d?: Delta) => d?.path.length === 2 && d.path[0] === RESUME_MARKER;

/** A marker is valid only as the first delta of an offered initial snapshot.
 * Never let a partial expansion reach the normal mirror reconciliation path. */
function expand(frame: DeltaFrame, snapshot: Snapshot) {
  const marker = frame.deltas[0]!;
  if (frame.paramEpoch || frame.windowReady || marker.path.length !== 2 ||
      marker.path[0] !== RESUME_MARKER || marker.path[1] !== snapshot.digest ||
      marker.weight !== 1 || marker.ackClientSeq !== undefined ||
      marker.clock.serverLsn !== frame.watermark || marker.clock.clientSeq !== 0 ||
      !AsyncResult.isSuccess(marker.value) || marker.value.waiting) return;
  const indices = marker.value.value;
  if (!Array.isArray(indices) || indices.length > snapshot.sorted.length + frame.deltas.length - 1) return;
  const keys = new Set<string>();
  const deltas: Delta[] = [];
  let cursor = 1;
  for (const index of indices) {
    if (!Number.isSafeInteger(index) || index < -1 || index >= snapshot.sorted.length) return;
    if (index === -1) {
      const delta = frame.deltas[cursor++];
      if (!delta || delta.path.length !== 1 || typeof delta.path[0] !== "string" ||
          delta.weight !== 1 || delta.ackClientSeq !== undefined ||
          delta.clock.serverLsn !== frame.watermark || delta.clock.clientSeq !== 0 ||
          !AsyncResult.isSuccess(delta.value) || delta.value.waiting ||
          !delta.value.value || typeof delta.value.value !== "object" || Array.isArray(delta.value.value)) return;
      keys.add(delta.path[0]);
      deltas.push(delta);
    } else {
      const row = snapshot.sorted[index]!;
      keys.add(row.key);
      deltas.push({ path: [row.key], value: AsyncResult.success(structuredClone(row.value), { timestamp: marker.value.timestamp }),
        weight: 1, clock: marker.clock });
    }
  }
  if (cursor !== frame.deltas.length || keys.size !== deltas.length || deltas.length === cursor - 1) return;
  const restored = { ...frame, deltas };
  const size = payloads.get(frame);
  if (size !== undefined) payloads.set(restored, size);
  return restored;
}

/** Pair one scoped route store with one client transport. No waiting by default. */
export function createRouteResumeClient(options: RouteResumeClientOptions) {
  const { maxRows = 2048, maxBytes = 2 * 1024 * 1024, waitForRestoreMs = 0 } = options;
  if (![maxRows, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError("Invalid resume budget");
  if (!Number.isSafeInteger(waitForRestoreMs) || waitForRestoreMs < 0 || waitForRestoreMs > 2_147_483_647)
    throw new RangeError("Invalid restore wait");
  const views = new Set(options.views);
  const cache = new Map<string, Snapshot>();
  // null marks an in-flight offer whose storage was cleared. A full reply
  // can still settle it; a complement now requires a fresh subscription.
  const pending = new Map<string, Snapshot | null>();
  const waiting = new Map<string, { timer: ReturnType<typeof setTimeout>; flush(): void }>();
  const encoder = new TextEncoder();
  let generation = 0, closed = false;
  let namespace: string | undefined;
  let reading: number | undefined;

  function clear() {
    generation++;
    reading = undefined;
    for (const item of waiting.values()) clearTimeout(item.timer);
    waiting.clear();
    namespace = undefined;
    cache.clear();
    pending.clear();
  }

  function releaseWaiting() {
    reading = undefined;
    for (const item of new Set(waiting.values())) item.flush();
  }

  function remember(entries: readonly StoredRoute[]) {
    const now = Date.now();
    let rows = maxRows, bytes = maxBytes;
    // Existing offers pin the exact immutable copy even after storage changes.
    for (const snapshot of new Set(pending.values())) {
      if (!snapshot) continue;
      rows -= snapshot.sorted.length;
      bytes -= snapshot.bytes;
    }
    for (const entry of [...entries].sort((a, b) => b.record.savedAt - a.record.savedAt)) {
      const { record, rows: data } = entry;
      if (!views.has(record.view) || record.tables.length !== 1 || !data.length || data.length > rows ||
          !Number.isFinite(record.savedAt) || record.savedAt > now ||
          !Number.isFinite(record.expiresAt) || record.expiresAt <= now ||
          data.some(row => row.table !== record.tables[0])) continue;
      try {
        const size = encoder.encode(JSON.stringify(entry)).length;
        if (size > bytes) continue;
        const { digest, sorted } = checkpoint(structuredClone(data.map(({ key, value }) => ({ key, value }))));
        cache.set(routeKey(record.view, record.paramsKey), {
          view: record.view, expiresAt: record.expiresAt, digest, sorted, bytes: size,
        });
        rows -= data.length;
        bytes -= size;
      } catch { /* Uncheckpointable rows still follow ordinary route restoration. */ }
    }
  }

  function storage(adapter: RouteStorage): RouteStorage {
    return {
      async read(scope) {
        if (namespace !== scope) clear();
        namespace = scope;
        const epoch = reading = ++generation;
        cache.clear();
        try {
          const entries = await adapter.read(scope);
          if (epoch === generation && !closed) remember(entries);
          return entries;
        } finally {
          if (reading === epoch) releaseWaiting();
        }
      },
      apply(scope, changes) {
        if (scope === namespace) {
          generation++;
          for (const change of changes) {
            cache.delete(change.route);
            if (change.type !== "drop") cache.delete(routeKey(change.record.view, change.record.paramsKey));
          }
        }
        return adapter.apply(scope, changes);
      },
      clear(scope) {
        if (scope === namespace) {
          generation++;
          cache.clear();
          for (const id of pending.keys()) pending.set(id, null);
          releaseWaiting();
        }
        return adapter.clear(scope);
      },
    };
  }

  function wrap<T extends Transport>(inner: T) {
    return wrapTransport(inner, ctx => ({
      send(msg, forward) {
        if ("cutId" in msg) waiting.get(msg.cutId)?.flush();
        if (msg.type === "unsubscribe") pending.delete(msg.cutId);
        if (msg.type !== "subscribe") return forward(msg);
        pending.delete(msg.cutId);
        if (!views.has(msg.view) || msg.paramEpoch || msg.window || msg.projectionReuse ||
            msg.planFingerprint !== undefined || msg.routeResume !== undefined) return forward(msg);
        let key: string;
        try { key = routeKey(msg.view, canonicalParams(msg.params)); }
        catch { return forward(msg); }
        const send = () => {
          const snapshot = cache.get(key);
          if (snapshot && snapshot.expiresAt <= Date.now()) cache.delete(key);
          if (pending.size < maxRows && snapshot && cache.has(key)) pending.set(msg.cutId, snapshot);
          try { forward({ ...msg, routeResume: pending.get(msg.cutId)?.digest ?? "" }); }
          catch (error) { pending.delete(msg.cutId); throw error; }
        };
        if (!waitForRestoreMs || reading === undefined || waiting.size >= maxRows) return send();
        // A dependent unsubscribe must also see the parent offer before it can cancel it.
        const ids = [msg.cutId, msg.bundle?.cutId, msg.bundle?.page?.cutId, msg.bundle?.index?.cutId,
          msg.bundle?.overflowPreview?.cutId].filter((id): id is string => id !== undefined);
        for (const id of ids) waiting.get(id)?.flush();
        const flush = () => {
          if (waiting.get(msg.cutId) !== item) return;
          clearTimeout(item.timer);
          for (const id of ids) waiting.delete(id);
          try { send(); }
          catch {
            clear();
            ctx.emitInbound({ type: "frame", frame: { cutId: "@resync", watermark: 0n, deltas: [] } });
          }
        };
        const item = { flush, timer: setTimeout(flush, waitForRestoreMs) };
        for (const id of ids) waiting.set(id, item);
      },
      receive(msg, forward) {
        if (msg?.type !== "frame") return forward(msg);
        const frame: DeltaFrame = msg.frame;
        if (frame.cutId === "@resync") clear();
        const snapshot = pending.get(frame.cutId);
        pending.delete(frame.cutId);
        if (!isMarker(frame.deltas[0]) && !(snapshot !== undefined && frame.deltas.some(isMarker))) return forward(msg);
        if (snapshot === undefined) return; // cancelled, superseded or reset
        let restored;
        try { if (snapshot) restored = expand(frame, snapshot); } catch { /* Fail closed below. */ }
        if (!snapshot || !restored) {
          clear();
          return forward({ type: "frame", frame: { cutId: "@resync", watermark: frame.watermark, deltas: [] } });
        }
        const received = frame.deltas.length - 1;
        forward({ ...msg, frame: restored });
        try { options.onResume?.(snapshot.view, restored.deltas.length - received, received); }
        catch { /* Observers cannot interrupt transport delivery. */ }
      },
      capabilities: {
        resetSession() {
          clear();
          (inner as Transport & { resetSession?: () => void }).resetSession?.();
        },
      },
      close() { closed = true; clear(); },
    }));
  }
  return { wrap, storage, clear };
}
