import type { StorageLike } from "./sync.js";

export interface MirrorOptions {
  /** Include schema version, account and authorization scope. */
  key: string;
  storage: "session" | "device" | StorageLike;
  restore?: boolean;
  ttlMs?: number;
  maxChars?: number;
  writeDelayMs?: number;
}

/** All storage access is lazy and best effort. A bad mirror must never stop sync. */
export function openMirror(options: MirrorOptions) {
  const { key, storage, maxChars = 524_288, ttlMs = 120_000 } = options;
  let store: StorageLike | undefined;
  try {
    // Node also exposes Web Storage in some releases. Its globals are shared
    // by requests, so only use browser shortcuts in a window.
    store = typeof storage !== "string" ? storage : typeof window === "undefined"
      ? undefined : storage === "session" ? window.sessionStorage : window.localStorage;
  } catch { /* unavailable outside the browser or blocked by policy */ }
  function clear() {
    try {
      if (store?.removeItem) store.removeItem(key);
      else store?.setItem(key, "");
    } catch { /* unavailable */ }
  }
  function read(restore: (record: unknown, remaining: number, deadline: number) => void) {
    if (options.restore === false) return;
    try {
      const raw = store?.getItem(key);
      if (!raw) return;
      if (raw.length > maxChars) return clear();
      const data = JSON.parse(raw);
      const deadline = data.saved + ttlMs;
      const remaining = deadline - Date.now();
      if (remaining > 0 && remaining <= ttlMs) restore(data, remaining, deadline);
      else clear();
    } catch { clear(); }
  }
  function write(record: object) {
    try {
      const raw = JSON.stringify({ saved: Date.now(), ...record });
      if (raw.length <= maxChars) store?.setItem(key, raw);
      else clear();
    } catch { clear(); }
  }
  return { read, write, clear, enabled: !!store };
}
