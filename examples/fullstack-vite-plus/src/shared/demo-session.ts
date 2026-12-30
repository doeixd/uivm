import type { ClientMessage } from "@doeixd/uivm/server";

export const MAX_CLIENT_STATE_ENTRIES = 500;
export const CLIENT_STATE_TTL_MS = 30 * 60_000;
export const MAX_QUEUED_CONTROLS_PER_CLIENT = 64;

/**
 * Bounded LRU + TTL map for per-client ephemeral state inside the singleton
 * Durable Object (`roleByClient`).
 */
export class ExpiringClientMap<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly maxEntries = MAX_CLIENT_STATE_ENTRIES,
    private readonly ttlMs = CLIENT_STATE_TTL_MS,
  ) {}

  get(key: string, now = Date.now()): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    entry.expiresAt = now + this.ttlMs;
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, now = Date.now()): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(now);
      while (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  pruneExpired(now = Date.now()): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(k);
      }
    }
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }
}

const normalizeClientId = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 128);
};

const extractCutClientId = (cutId: unknown): string | undefined => {
  if (typeof cutId !== "string" || !cutId) return undefined;
  if (cutId.startsWith("cut:")) {
    const seg = cutId.split(":")[1];
    return normalizeClientId(seg);
  }
  const firstColon = cutId.indexOf(":");
  if (firstColon > 0) {
    return normalizeClientId(cutId.slice(0, firstColon));
  }
  return undefined;
};

const extractClientIdFromMessages = (messages?: readonly ClientMessage[]): string | undefined => {
  if (!messages) return undefined;
  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const obj = item as { readonly clientId?: unknown; readonly cutId?: unknown };
    const found = normalizeClientId(obj.clientId) ?? extractCutClientId(obj.cutId);
    if (found) return found;
  }
  return undefined;
};

export const extractClientId = (
  request: Request,
  url: URL,
  messages?: readonly ClientMessage[],
): string =>
  normalizeClientId(request.headers.get("x-pulse-client-id")) ??
  normalizeClientId(url.searchParams.get("clientId")) ??
  extractClientIdFromMessages(messages) ??
  "anon";

export const sessionClientIdOf = (session: unknown): string =>
  session && typeof session === "object" && "clientId" in session
    ? normalizeClientId((session as { readonly clientId?: unknown }).clientId) ?? "anon"
    : "anon";
