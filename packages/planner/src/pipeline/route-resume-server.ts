import { AsyncResult, stringifyDeltaFrame, type DeltaFrame } from "@doeixd/uivm-core";
import { checkpoint, type CheckpointRow, RESUME_MARKER } from "./route-resume.js";

interface History {
  readonly hashes: readonly string[];
  readonly expires: number;
  readonly bytes: number;
}

/**
 * Compress an already authorized initial frame. History stores only sorted
 * key-sensitive hashes. Defaults are 64 snapshots, 1,000 rows per frame,
 * a two-minute lifetime and 2 MiB for both a full frame and total history.
 */
export function createRouteResumeServer(options: {
  readonly views: readonly string[];
  readonly maxEntries?: number;
  readonly maxRows?: number;
  readonly ttlMs?: number;
  readonly maxBytes?: number;
}) {
  const { maxEntries = 64, maxRows = 1000, ttlMs = 120_000, maxBytes = 2 * 1024 * 1024 } = options;
  if (![maxEntries, maxRows, ttlMs, maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError("Invalid route resume budget");
  }
  const allowed = new Set(options.views);
  const history = new Map<string, History>();
  const encoder = new TextEncoder();
  let used = 0;

  function remove(key: string) {
    const entry = history.get(key);
    if (entry) {
      used -= entry.bytes;
      history.delete(key);
    }
    return entry;
  }

  function compress(view: string, paramsKey: string, offer: string, frame: DeltaFrame): DeltaFrame {
    if (!allowed.has(view) || typeof offer !== "string" || (offer !== "" && !/^[a-f0-9]{64}$/.test(offer)) ||
        !frame.deltas.length || frame.deltas.length > maxRows || paramsKey.length > maxBytes) return frame;
    try {
      const first = frame.deltas[0]!;
      const rows: CheckpointRow[] = [];
      const positions = new Map<string, number>();
      for (const delta of frame.deltas) {
        const key = delta.path[0];
        if (delta.path.length !== 1 || typeof key !== "string" || positions.has(key) ||
            delta.weight !== 1 || delta.ackClientSeq !== undefined ||
            delta.clock.serverLsn !== first.clock.serverLsn || delta.clock.clientSeq !== first.clock.clientSeq ||
            !AsyncResult.isSuccess(delta.value) || delta.value.waiting) return frame;
        positions.set(key, rows.length);
        rows.push({ key, value: delta.value.value as Record<string, unknown> });
      }
      const full = encoder.encode(stringifyDeltaFrame(frame)).length;
      if (full > maxBytes) return frame;
      const { digest, hashes, sorted } = checkpoint(rows);
      const identity = (id: string) => JSON.stringify([view, paramsKey, id]);
      const key = identity(digest);
      const bytes = encoder.encode(key).length + encoder.encode(JSON.stringify(hashes)).length;
      if (bytes > maxBytes) return frame;

      const now = Date.now();
      const prior = offer ? remove(identity(offer)) : undefined;
      if (prior && prior.expires > now) {
        history.set(identity(offer), prior);
        used += prior.bytes;
      }
      // Register even a cache miss so the next reload can use today's snapshot.
      remove(key);
      while (history.size >= maxEntries || used + bytes > maxBytes) remove(history.keys().next().value!);
      history.set(key, { hashes, bytes, expires: now + ttlMs });
      used += bytes;
      if (!prior || prior.expires <= now) return frame;

      // Emit positions only for current members. A missing or unauthorized
      // historical key has no representation in the response.
      const previous = new Map(prior.hashes.map((hash, i) => [hash, i]));
      const indices: number[] = [];
      for (let i = 0; i < sorted.length; i++) {
        indices[positions.get(sorted[i]!.key)!] = previous.get(hashes[i]!) ?? -1;
      }
      const changed = frame.deltas.filter((_, i) => indices[i] === -1);
      if (changed.length === rows.length) return frame;
      const compressed: DeltaFrame = {
        ...frame,
        deltas: [
          { path: [RESUME_MARKER, offer], weight: 1, clock: first.clock, value: AsyncResult.success(indices) },
          ...changed,
        ],
      };
      return encoder.encode(stringifyDeltaFrame(compressed)).length < full ? compressed : frame;
    } catch {
      // Negotiation must not interfere with ordinary snapshot delivery.
      return frame;
    }
  }
  return { compress };
}
