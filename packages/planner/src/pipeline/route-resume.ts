import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { canonical } from "./route-json.js";

export const RESUME_MARKER = "@route-resume-v1";
export type CheckpointRow = { key: string; value: Record<string, unknown> };

// Derive the checkpoint from the committed rows themselves. An interrupted
// transaction cannot leave a newer token pointing to an older set of rows.
export function checkpoint(rows: readonly CheckpointRow[]) {
  const sorted = [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const encoder = new TextEncoder();
  const digest = sha256.create().update(encoder.encode(RESUME_MARKER));
  const hashes = sorted.map(({ key, value }, i) => {
    if (typeof key !== "string" || key === sorted[i - 1]?.key || !value ||
        typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid checkpoint row");
    const hash = sha256(encoder.encode(canonical({ key, value })));
    digest.update(hash);
    return bytesToHex(hash);
  });
  return { sorted, hashes, digest: bytesToHex(digest.digest()) };
}
