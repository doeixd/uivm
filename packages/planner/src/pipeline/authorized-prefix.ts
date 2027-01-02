/** Server-side, one ordered page to one primary-key detail. The caller supplies
 * an already authorized page and independently authorized, field-masked details
 * at the same revision. Never bind this configuration from a client message.
 */
export interface AuthorizedPrefix<Row, Key extends string | number, Detail> {
  readonly page: readonly Row[];
  readonly first?: number;
  readonly maxBytes?: number;
  /** Only prioritize a direct destination if it is already in this prefix. */
  readonly selected?: Key;
  /** False for unsupported local filters. */
  readonly equivalent: boolean;
  /** Check cancellation, scope, revision, and authorization generation. */
  readonly isCurrent: () => boolean;
  /** Strict total order including the primary-key tie breaker. */
  readonly compare: (a: Row, b: Row) => number;
  /** Return undefined for out-of-scope rows or ambiguous keys. */
  readonly key: (row: Row) => Key | undefined;
  /** Omit denied, failed or incomplete members, including incomplete relations. */
  readonly resolve: (keys: readonly Key[]) => Promise<ReadonlyMap<Key, Detail>>;
  /** Validate both key and scope on the independently authorized result. */
  readonly matches: (row: Row, detail: Detail) => boolean;
  /** Encode a complete, independently framed part including its envelope. */
  readonly encode: (key: Key, detail: Detail) => Uint8Array;
}

/** Select one bounded group without issuing a second list read. A fallback
 * contains no data. Recheck isCurrent at handoff if delivery is asynchronous.
 */
export async function resolveAuthorizedPrefix<Row, Key extends string | number, Detail>(
  options: AuthorizedPrefix<Row, Key, Detail>,
) {
  const { page, first = 10, maxBytes = 128 * 1024, isCurrent, selected } = options;
  if (!Number.isSafeInteger(first) || first < 1 || first > 100 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Invalid prefix budget");
  const fallback = { status: "fallback" } as const;
  if (!options.equivalent || !isCurrent()) return fallback;
  const parents = new Map<Key, Row>();
  for (let i = 0; i < Math.min(page.length, first); i++) {
    const row = page[i]!;
    const key = options.key(row);
    if (key === undefined || parents.has(key) ||
        (typeof key === "number" && !Number.isFinite(key))) return fallback;
    if (i) {
      const order = options.compare(page[i - 1]!, row);
      if (!Number.isFinite(order) || order >= 0) return fallback;
    }
    parents.set(key, row);
  }
  const keys = [...parents.keys()];
  if (selected !== undefined && parents.has(selected)) {
    keys.splice(keys.indexOf(selected), 1);
    keys.unshift(selected);
  }
  const parts = new Map<Key, Uint8Array>();
  const missing = new Map<Key, "unavailable" | "overflow">();
  let bytes = 0;
  if (keys.length) {
    let details: ReadonlyMap<Key, Detail>;
    try {
      details = await options.resolve([...keys]);
    } catch {
      return fallback;
    }
    if (!isCurrent()) return fallback;
    let overflow = false;
    for (const key of keys) {
      if (!overflow) {
        const detail = details.get(key);
        try {
          if (detail !== undefined && options.matches(parents.get(key)!, detail)) {
            const part = options.encode(key, detail);
            if (part.byteLength > maxBytes - bytes) overflow = true;
            else if (part.byteLength) {
              parts.set(key, part);
              bytes += part.byteLength;
              continue;
            }
          }
        } catch {
          // Isolate a failed part. Never expose raw child errors to the caller.
        }
      }
      missing.set(key, overflow ? "overflow" : "unavailable");
    }
  }
  if (!isCurrent()) return fallback;
  return { status: missing.size ? "partial" : "complete", parts, missing, bytes } as const;
}
