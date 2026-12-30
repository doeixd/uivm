/**
 * Versioned passive inspection protocol (v1) for `@doeixd/uivm/devtools`.
 *
 * Zero external dependencies. Powers the floating overlay, Vite DevTools Kit
 * dock panels, and headless CLI consumers with passive observation, private-by-default
 * redaction, count+byte bounded ring buffers, and WeakMap DOM attribution.
 */

import {
  getDirectNodeAttribution,
  type DomBindingAttribution,
} from "./attribution-store.js";
import type {
  DevtoolsClientEvent,
  DevtoolsClientLike,
  DevtoolsInspectSnapshot,
} from "./devtools.js";

/* -------------------------------------------------------------------------- */
/* TraceEvent v1 Protocol Types                                               */
/* -------------------------------------------------------------------------- */

export type TraceEventOrigin = "browser" | "server";

export type TraceEventKind =
  | "write"
  | "send"
  | "commit"
  | "ack"
  | "delta"
  | "reconcile"
  | "derive"
  | "bind"
  | "dispose"
  | "reject"
  | "hydrate"
  | "preload"
  | "transition";

export interface TraceEvent {
  readonly version: 1;
  readonly generation: number;
  readonly seq: number;
  readonly origin: TraceEventOrigin;
  readonly traceId: string;
  readonly eventId: string;
  readonly parentIds: readonly string[];
  readonly definitionId: string;
  readonly instanceId?: string;
  readonly kind: TraceEventKind;
  readonly fields?: readonly string[];
  readonly rowsIn?: number;
  readonly rowsOut?: number;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface TraceEventInput {
  readonly origin?: TraceEventOrigin;
  readonly traceId?: string;
  readonly eventId?: string;
  readonly parentIds?: readonly string[];
  readonly definitionId: string;
  readonly instanceId?: string;
  readonly kind: TraceEventKind;
  readonly fields?: readonly string[];
  readonly rowsIn?: number;
  readonly rowsOut?: number;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface TraceCursor {
  readonly generation: number;
  readonly seq: number;
}

export interface TraceBatch {
  readonly events: readonly TraceEvent[];
  readonly nextCursor: TraceCursor;
  readonly gap: boolean;
  readonly droppedCount: number;
}

export interface TraceProfileSummary {
  readonly active: boolean;
  readonly startedAt?: string;
  readonly stoppedAt?: string;
  readonly elapsedMs: number;
  readonly totalEvents: number;
  readonly writes: number;
  readonly sends: number;
  readonly acks: number;
  readonly deltas: number;
  readonly rejects: number;
  readonly mounts: number;
  readonly disposals: number;
  readonly derives: number;
  readonly reconciles: number;
  readonly bytes: number;
  readonly durationMs: number;
  readonly droppedCount: number;
}

export interface RedactedTraceExport {
  readonly version: 1;
  readonly exportedAt: string;
  readonly generation: number;
  readonly summary: TraceProfileSummary;
  readonly events: readonly TraceEvent[];
}

export interface TraceRecorderStats {
  readonly count: number;
  readonly bytes: number;
  readonly droppedCount: number;
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly generation: number;
  readonly seq: number;
}

export interface TraceRecorderOptions {
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  readonly generation?: number;
  readonly now?: () => number;
}

export interface TraceRecorder {
  readonly version: 1;
  cursor(): TraceCursor;
  getEventsSince(cursor?: TraceCursor | number): TraceBatch;
  subscribeFrom(cursor: TraceCursor | number | undefined, listener: (batch: TraceBatch) => void): () => void;
  record(input: TraceEventInput): TraceEvent;
  startProfiling(): void;
  stopProfiling(): TraceProfileSummary;
  isProfiling(): boolean;
  getProfileSummary(): TraceProfileSummary;
  exportRedactedTrace(): RedactedTraceExport;
  stats(): TraceRecorderStats;
  clear(): void;
  dispose(): void;
}

/* -------------------------------------------------------------------------- */
/* Redaction (Private by Default, Getter-Safe)                                */
/* -------------------------------------------------------------------------- */

export interface RedactOptions {
  readonly maxStringLength?: number;
  readonly maxDepth?: number;
  readonly maxArrayLength?: number;
}

const SENSITIVE_KEY_CI_RE =
  /(?:password|passwd|passphrase|secret|token|cookie|set[-_]?cookie|authorization|authenticate|authentication|oauth|csrf|xsrf|bearer|(?<![a-z])jwt(?![a-z])|session|credential|api[-_]?key|ssn|credit[-_]?card|raw[-_]?sql|(?<![a-z])sql|sql(?![a-z])|private|raw[-_]?payload|raw[-_]?body|form[-_]?payload)/i;

const SENSITIVE_AUTH_KEY_RE =
  /(?:^|[^a-zA-Z])auth(?:$|[^a-zA-Z])|[a-z]Auth(?:$|[^a-z])|^auth(?=[A-Z0-9_-]|$)|^AUTH(?=[_-]|$)/;

const INLINE_CREDENTIAL_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/:]+=*/gi;

const RAW_PAYLOAD_KEYS = new Set([
  "payload",
  "rawPayload",
  "input",
  "body",
  "row",
  "rows",
  "patch",
  "formData",
]);

export function isSensitiveTraceKey(key: string): boolean {
  return SENSITIVE_KEY_CI_RE.test(key) || SENSITIVE_AUTH_KEY_RE.test(key);
}

function redactStr(v: string, maxLen: number): string {
  const s = v.replace(INLINE_CREDENTIAL_RE, "[REDACTED]");
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 13))}…[truncated]`;
}

function safeKeyString(key: unknown, maxLen: number): string {
  if (typeof key === "string") return redactStr(key, maxLen);
  if (typeof key === "number" || typeof key === "boolean" || typeof key === "bigint") {
    return String(key);
  }
  if (typeof key === "symbol") return String(key);
  if (key === null) return "null";
  if (key === undefined) return "undefined";
  try {
    return redactStr(String(key), maxLen);
  } catch {
    return "[Object]";
  }
}

function setSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * Recursively sanitizes values before display, copy, or export:
 * strips sensitive keys, truncates long strings, breaks cycles, handles binary
 * views / Maps / Sets / Errors / BigInts safely, and NEVER invokes accessor
 * getters via blanket property enumeration.
 *
 * `JSON.stringify(redactTraceValue(x))` is guaranteed never to throw.
 */
export function redactTraceValue(value: unknown, options: RedactOptions = {}): unknown {
  const maxStr = Math.max(
    24,
    Number.isFinite(options.maxStringLength) ? (options.maxStringLength as number) : 256,
  );
  const maxDepth = Math.max(
    1,
    Number.isFinite(options.maxDepth) ? Math.floor(options.maxDepth as number) : 6,
  );
  const maxArr = Math.max(
    1,
    Number.isFinite(options.maxArrayLength) ? Math.floor(options.maxArrayLength as number) : 64,
  );
  const seen = new WeakSet<object>();

  const visit = (v: unknown, depth: number): unknown => {
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === "boolean" || t === "number") return v;
    if (t === "bigint") return `${v.toString()}n`;
    if (t === "string") return redactStr(v as string, maxStr);
    if (t === "function" || t === "symbol") return undefined;
    if (depth > maxDepth) return "[MaxDepth]";

    const obj = v as object;
    if (seen.has(obj)) return "[Circular]";
    seen.add(obj);
    try {
      if (obj instanceof Date) {
        const ms = obj.getTime();
        return Number.isNaN(ms) ? "Invalid Date" : obj.toISOString();
      }
      if (obj instanceof RegExp) {
        return redactStr(obj.toString(), maxStr);
      }
      if (ArrayBuffer.isView(obj)) {
        const tag = obj.constructor?.name || "TypedArray";
        return `[${tag}(${obj.byteLength})]`;
      }
      if (obj instanceof ArrayBuffer) {
        return `[ArrayBuffer(${obj.byteLength})]`;
      }
      if (obj instanceof Error) {
        let name = "Error";
        let message = "";
        try {
          if (typeof obj.name === "string") name = redactStr(obj.name, maxStr);
        } catch {
          /* ignore hostile getter */
        }
        try {
          if (typeof obj.message === "string") message = redactStr(obj.message, maxStr);
        } catch {
          /* ignore hostile getter */
        }
        return { name, message };
      }
      if (Array.isArray(obj)) {
        const out: unknown[] = [];
        const limit = Math.min(obj.length, maxArr);
        for (let i = 0; i < limit; i++) {
          const item = visit(obj[i], depth + 1);
          if (item !== undefined) out.push(item);
        }
        if (obj.length > maxArr) out.push(`[+${obj.length - maxArr} more]`);
        return out;
      }
      if (obj instanceof Set) {
        const out: unknown[] = [];
        let idx = 0;
        for (const rawItem of obj) {
          if (idx >= maxArr) break;
          idx++;
          const item = visit(rawItem, depth + 1);
          if (item !== undefined) out.push(item);
        }
        if (obj.size > maxArr) out.push(`[+${obj.size - maxArr} more]`);
        return out;
      }
      if (obj instanceof Map) {
        const out: Record<string, unknown> = {};
        let idx = 0;
        for (const [k, val] of obj.entries()) {
          if (idx >= maxArr) {
            setSafeProp(out, "__truncated__", `[+${obj.size - maxArr} more]`);
            break;
          }
          idx++;
          const ks = safeKeyString(k, maxStr);
          if (isSensitiveTraceKey(ks)) continue;
          const s = visit(val, depth + 1);
          if (s !== undefined) setSafeProp(out, ks, s);
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      let keys: string[];
      try {
        keys = Object.getOwnPropertyNames(obj);
      } catch {
        return "[Uninspectable]";
      }
      for (const k of keys) {
        if (isSensitiveTraceKey(k)) continue;
        let d: PropertyDescriptor | undefined;
        try {
          d = Object.getOwnPropertyDescriptor(obj, k);
        } catch {
          continue;
        }
        if (!d || !d.enumerable || !("value" in d)) continue;
        const s = visit(d.value, depth + 1);
        if (s !== undefined) setSafeProp(out, k, s);
      }
      return out;
    } catch {
      return "[Uninspectable]";
    } finally {
      seen.delete(obj);
    }
  };

  return visit(value, 0);
}

/* -------------------------------------------------------------------------- */
/* Bounded Passive TraceRecorder                                              */
/* -------------------------------------------------------------------------- */

const defaultNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

const measureBytes = (v: unknown): number => {
  try {
    return (JSON.stringify(v) ?? "").length;
  } catch {
    return 128;
  }
};

interface Counters {
  totalEvents: number;
  writes: number;
  sends: number;
  acks: number;
  deltas: number;
  rejects: number;
  mounts: number;
  disposals: number;
  derives: number;
  reconciles: number;
  bytes: number;
  durationMs: number;
  droppedCount: number;
}

const zeroCounters = (): Counters => ({
  totalEvents: 0,
  writes: 0,
  sends: 0,
  acks: 0,
  deltas: 0,
  rejects: 0,
  mounts: 0,
  disposals: 0,
  derives: 0,
  reconciles: 0,
  bytes: 0,
  durationMs: 0,
  droppedCount: 0,
});

const KIND_COUNTER: Record<TraceEventKind, keyof Counters> = {
  write: "writes",
  send: "sends",
  ack: "acks",
  commit: "acks",
  delta: "deltas",
  reject: "rejects",
  bind: "mounts",
  hydrate: "mounts",
  dispose: "disposals",
  derive: "derives",
  reconcile: "reconciles",
  preload: "mounts",
  transition: "derives",
};

function bumpCounters(c: Counters, ev: TraceEvent, approxBytes: number, dropped: number): void {
  c.totalEvents++;
  c.bytes += ev.bytes ?? approxBytes;
  c.droppedCount += dropped;
  if (typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs)) c.durationMs += ev.durationMs;
  c[KIND_COUNTER[ev.kind]]++;
}

export function createTraceRecorder(
  client: Pick<DevtoolsClientLike, "subscribeEvents">,
  options: TraceRecorderOptions = {},
): TraceRecorder {
  const maxEvents = Math.max(
    1,
    Number.isFinite(options.maxEvents) ? Math.floor(options.maxEvents as number) : 500,
  );
  const maxBytes = Math.max(
    256,
    Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes as number) : 512_000,
  );
  const now = options.now ?? defaultNow;

  let generation = options.generation ?? 1;
  let seq = 0;
  let traceCounter = 0;
  let totalBytes = 0;
  let droppedTotal = 0;
  let entries: Array<{ readonly event: TraceEvent; readonly bytes: number }> = [];
  let disposed = false;

  const seqTrace = new Map<number, { traceId: string; lastId: string; sentAt: number; def?: string; key?: string }>();
  const cutTrace = new Map<string, { traceId: string; lastId: string; view: string }>();
  const schedTrace = new Map<string, { traceId: string; lastId: string }>();

  let profiling = false;
  let hasProfileSession = false;
  let startedAt: string | undefined;
  let stoppedAt: string | undefined;
  let startPerf = 0;
  let frozenElapsed = 0;
  let liveCounters = zeroCounters();
  let profCounters = zeroCounters();

  const subs = new Set<{ cursor: TraceCursor; listener: (batch: TraceBatch) => void }>();

  const cursor = (): TraceCursor => ({ generation, seq });

  function getEventsSince(rawCursor?: TraceCursor | number): TraceBatch {
    const rawCur: TraceCursor =
      rawCursor === undefined
        ? { generation, seq: 0 }
        : typeof rawCursor === "number"
          ? { generation, seq: rawCursor }
          : rawCursor;
    const curSeq = Math.max(0, Number.isFinite(rawCur.seq) ? Math.floor(rawCur.seq) : 0);
    const nextCursor = cursor();
    if (rawCur.generation !== generation) {
      return { events: entries.map((e) => e.event), nextCursor, gap: true, droppedCount: droppedTotal };
    }
    if (entries.length === 0) {
      const gap = curSeq < seq;
      return { events: [], nextCursor, gap, droppedCount: gap ? seq - curSeq : 0 };
    }
    const firstSeq = entries[0]!.event.seq;
    const gap = curSeq < firstSeq - 1;
    const out: TraceEvent[] = [];
    for (const e of entries) if (e.event.seq > curSeq) out.push(e.event);
    return { events: out, nextCursor, gap, droppedCount: gap ? firstSeq - 1 - curSeq : 0 };
  }

  function pushEvent(input: TraceEventInput): TraceEvent {
    seq++;
    const safeFields = input.fields?.filter((f) => typeof f === "string" && !isSensitiveTraceKey(f));
    const rawMeta = input.meta ? redactTraceValue(input.meta) : undefined;
    let safeMeta =
      rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) && Object.keys(rawMeta).length > 0
        ? (rawMeta as Record<string, unknown>)
        : undefined;
    if (safeMeta && (input.kind === "preload" || input.kind === "transition") && "params" in safeMeta) {
      safeMeta = { ...safeMeta, params: "[REDACTED]", paramsRedacted: true };
    }

    let ev: TraceEvent = {
      version: 1,
      generation,
      seq,
      origin: input.origin ?? "browser",
      traceId: input.traceId ?? `tr-${generation}-${++traceCounter}`,
      eventId: input.eventId ?? `ev-${generation}-${seq}`,
      parentIds: input.parentIds ? [...input.parentIds] : [],
      definitionId: input.definitionId,
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      kind: input.kind,
      ...(safeFields && safeFields.length > 0 ? { fields: safeFields } : {}),
      ...(input.rowsIn !== undefined ? { rowsIn: input.rowsIn } : {}),
      ...(input.rowsOut !== undefined ? { rowsOut: input.rowsOut } : {}),
      ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(safeMeta ? { meta: safeMeta } : {}),
    };

    let bytes = measureBytes(ev);
    if (bytes > maxBytes && ev.meta) {
      const { meta: _m, ...trimmed } = ev;
      ev = trimmed;
      bytes = measureBytes(ev);
    }
    if (bytes > maxBytes && (ev.fields || ev.parentIds.length > 0)) {
      const { fields: _f, ...trimmed } = ev;
      ev = { ...trimmed, parentIds: [] };
      bytes = measureBytes(ev);
    }

    let evicted = 0;
    while (entries.length > 0 && (entries.length >= maxEvents || totalBytes + bytes > maxBytes)) {
      totalBytes -= entries.shift()!.bytes;
      droppedTotal++;
      evicted++;
    }
    if (bytes <= maxBytes) {
      entries.push({ event: ev, bytes });
      totalBytes += bytes;
    } else {
      droppedTotal++;
      evicted++;
    }

    bumpCounters(liveCounters, ev, bytes, evicted);
    if (profiling) bumpCounters(profCounters, ev, bytes, evicted);

    for (const s of [...subs]) {
      const batch = getEventsSince(s.cursor);
      if (batch.events.length > 0 || batch.gap) {
        s.cursor = batch.nextCursor;
        try {
          s.listener(batch);
        } catch {
          /* isolate */
        }
      }
    }
    return ev;
  }

  function clear(): void {
    entries = [];
    totalBytes = 0;
    droppedTotal = 0;
    seq = 0;
    generation++;
    seqTrace.clear();
    cutTrace.clear();
    schedTrace.clear();
    profiling = false;
    hasProfileSession = false;
    startedAt = undefined;
    stoppedAt = undefined;
    frozenElapsed = 0;
    liveCounters = zeroCounters();
    profCounters = zeroCounters();

    const nextCursor = cursor();
    for (const s of [...subs]) {
      s.cursor = nextCursor;
      try {
        s.listener({ events: [], nextCursor, gap: true, droppedCount: 0 });
      } catch {
        /* isolate */
      }
    }
  }

  function onClientEvent(event: DevtoolsClientEvent): void {
    if (disposed) return;
    if (event.type === "session:reset") {
      clear();
      return;
    }

    const rec = event as unknown as Record<string, unknown>;
    const meta: Record<string, unknown> = { eventType: event.type };
    for (const k of Object.getOwnPropertyNames(rec)) {
      // The Queries tab reads plans from activeCuts. Copying the whole plan on
      // every mount makes recording and exporting navigation traces expensive.
      if (k === "plan" && event.type === "cut:mount") continue;
      if (k === "type" || isSensitiveTraceKey(k) || RAW_PAYLOAD_KEYS.has(k)) continue;
      const d = Object.getOwnPropertyDescriptor(rec, k);
      if (d && d.enumerable && "value" in d && d.value !== undefined) meta[k] = d.value;
    }
    const fields = Array.isArray(rec.fields) ? rec.fields.filter((f): f is string => typeof f === "string") : undefined;
    const bytes = typeof rec.bytes === "number" ? rec.bytes : undefined;
    const durationMs = typeof rec.durationMs === "number" ? rec.durationMs : undefined;

    if (event.type === "mutation:write" || event.type === "mutation:send" || event.type === "action:send") {
      const isAction = event.type === "action:send";
      const cSeq = event.clientSeq;
      const prev = cSeq !== undefined ? seqTrace.get(cSeq) : undefined;
      const traceId = prev?.traceId ?? `${isAction ? "act" : "tx"}-${generation}-${cSeq ?? ++traceCounter}`;
      const def = (isAction ? event.action : event.table) ?? prev?.def ?? (isAction ? "action" : "mutation");
      const inst = isAction ? (cSeq !== undefined ? String(cSeq) : undefined) : (event.key ?? prev?.key);
      const ev = pushEvent({
        origin: "browser",
        traceId,
        parentIds: prev ? [prev.lastId] : [],
        definitionId: def,
        instanceId: inst,
        kind: event.type === "mutation:write" ? "write" : "send",
        fields,
        bytes,
        durationMs,
        meta,
      });
      if (cSeq !== undefined) seqTrace.set(cSeq, { traceId, lastId: ev.eventId, sentAt: now(), def, key: inst });
      return;
    }

    if (event.type === "mutation:ack" || event.type === "action:ack") {
      const isAction = event.type === "action:ack";
      const cSeq = event.clientSeq;
      const prev = cSeq !== undefined ? seqTrace.get(cSeq) : undefined;
      const traceId = prev?.traceId ?? `${isAction ? "act" : "tx"}-${generation}-${cSeq ?? ++traceCounter}`;
      pushEvent({
        origin: "server",
        traceId,
        parentIds: prev ? [prev.lastId] : [],
        definitionId: (isAction ? event.action : event.table) ?? prev?.def ?? (isAction ? "action" : "mutation"),
        instanceId: isAction ? (cSeq !== undefined ? String(cSeq) : undefined) : (event.key ?? prev?.key),
        kind: event.ok === false ? "reject" : "ack",
        fields,
        bytes,
        durationMs: durationMs ?? (prev ? Math.max(0, Math.round((now() - prev.sentAt) * 100) / 100) : undefined),
        meta,
      });
      if (cSeq !== undefined) seqTrace.delete(cSeq);
      return;
    }

    if (event.type.startsWith("cut:")) {
      const cutKey = event.cutId ?? event.view ?? "";
      const prev = cutKey ? cutTrace.get(cutKey) : undefined;
      const traceId = prev?.traceId ?? `cut-${generation}-${cutKey || ++traceCounter}`;
      const viewName = event.view ?? prev?.view ?? (cutKey || "view");
      const kind: TraceEventKind =
        event.type === "cut:mount"
          ? event.fromPreload
            ? "hydrate"
            : "bind"
          : event.type === "cut:frame"
            ? "delta"
            : event.type === "cut:dispose"
              ? "dispose"
              : "derive";
      const dc = event.type === "cut:frame" ? (event.deltaCount ?? 0) : undefined;
      const ev = pushEvent({
        origin: event.type === "cut:frame" ? "server" : "browser",
        traceId,
        parentIds: event.type === "cut:mount" ? [] : prev ? [prev.lastId] : [],
        definitionId: viewName,
        instanceId: event.cutId,
        kind,
        rowsIn: dc,
        rowsOut: dc,
        bytes,
        durationMs,
        meta,
      });
      if (cutKey) {
        if (event.type === "cut:dispose") cutTrace.delete(cutKey);
        else if (event.type === "cut:mount" || event.type === "cut:params") {
          cutTrace.set(cutKey, { traceId, lastId: ev.eventId, view: viewName });
        }
      }
      return;
    }

    const isPreload = event.type.startsWith("preload:") || event.type.startsWith("scheduler:") || event.type === "preload";
    const isTrans = !isPreload && (event.type.startsWith("transition:") || event.type === "transition");
    if (isPreload || isTrans) {
      const stage = event.type.includes(":")
        ? event.type.slice(event.type.indexOf(":") + 1)
        : String(rec.stage ?? rec.event ?? rec.phase ?? (isPreload ? "preload" : "transition"));
      const key = isPreload
        ? String(rec.jobId ?? event.cutId ?? event.view ?? "")
        : rec.navigationId !== undefined
          ? String(rec.navigationId)
          : String(rec.to ?? "");
      const mapKey = key ? `${isPreload ? "p" : "t"}:${key}` : "";
      const prev = mapKey ? schedTrace.get(mapKey) : undefined;
      const traceId = prev?.traceId ?? `${isPreload ? "pre" : "nav"}-${generation}-${key || ++traceCounter}`;
      meta.stage = stage;
      const rowsOut = isPreload
        ? typeof rec.confirmedRows === "number"
          ? rec.confirmedRows
          : typeof rec.loadedRows === "number"
            ? rec.loadedRows
            : undefined
        : undefined;
      const ev = pushEvent({
        origin: isPreload && stage === "confirmed" ? "server" : "browser",
        traceId,
        parentIds: prev ? [prev.lastId] : [],
        definitionId: isPreload ? (event.view ?? (key || "scheduler")) : String(rec.to ?? event.view ?? "navigation"),
        instanceId: key || undefined,
        kind: isPreload ? "preload" : "transition",
        rowsOut,
        bytes,
        durationMs,
        meta,
      });
      if (mapKey) {
        if (/^(?:completed|cancelled|failed|evicted|committed|superseded|error)$/.test(stage)) {
          schedTrace.delete(mapKey);
        } else {
          schedTrace.set(mapKey, { traceId, lastId: ev.eventId });
        }
      }
      return;
    }

    const kind: TraceEventKind =
      event.type === "reconcile" || event.type === "commit" || event.type === "hydrate" ? event.type : "derive";
    pushEvent({
      origin: "browser",
      definitionId: event.view ?? event.table ?? event.action ?? event.type,
      instanceId: event.cutId ?? event.key,
      kind,
      fields,
      bytes,
      durationMs,
      meta,
    });
  }

  let unsubClient = client.subscribeEvents?.(onClientEvent);

  const getProfileSummary = (): TraceProfileSummary => {
    const c = hasProfileSession ? profCounters : liveCounters;
    return {
      active: profiling,
      ...(startedAt ? { startedAt } : {}),
      ...(stoppedAt ? { stoppedAt } : {}),
      elapsedMs: profiling ? Math.max(0, Math.round((now() - startPerf) * 100) / 100) : frozenElapsed,
      ...c,
      durationMs: Math.round(c.durationMs * 100) / 100,
    };
  };

  return {
    version: 1,
    cursor,
    getEventsSince,
    subscribeFrom(rawCursor, listener) {
      const initial = getEventsSince(rawCursor);
      const sub = { cursor: initial.nextCursor, listener };
      subs.add(sub);
      if (initial.events.length > 0 || initial.gap) {
        try {
          listener(initial);
        } catch {
          /* isolate */
        }
      }
      return () => {
        subs.delete(sub);
      };
    },
    record: pushEvent,
    startProfiling() {
      profiling = true;
      hasProfileSession = true;
      startedAt = new Date().toISOString();
      stoppedAt = undefined;
      startPerf = now();
      frozenElapsed = 0;
      profCounters = zeroCounters();
    },
    stopProfiling() {
      if (profiling) {
        frozenElapsed = Math.max(0, Math.round((now() - startPerf) * 100) / 100);
        stoppedAt = new Date().toISOString();
        profiling = false;
      }
      return getProfileSummary();
    },
    isProfiling: () => profiling,
    getProfileSummary,
    exportRedactedTrace: () => ({
      version: 1,
      exportedAt: new Date().toISOString(),
      generation,
      summary: getProfileSummary(),
      events: entries.map((e) => redactTraceValue(e.event) as TraceEvent),
    }),
    stats: () => ({
      count: entries.length,
      bytes: totalBytes,
      droppedCount: droppedTotal,
      maxEvents,
      maxBytes,
      generation,
      seq,
    }),
    clear,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubClient?.();
      } catch {
        /* ignore */
      }
      unsubClient = undefined;
      subs.clear();
      seqTrace.clear();
      cutTrace.clear();
      schedTrace.clear();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* WeakMap DOM Attribution Registry (Zero Strong Node References)             */
/* -------------------------------------------------------------------------- */

export interface DomSourceSpan {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

export interface DomAttributionMeta {
  readonly kind?: "binding" | "component" | "surface" | "view" | "fragment" | "cut" | "list" | "element";
  readonly label?: string;
  readonly binding?: string;
  readonly component?: string;
  readonly surface?: string;
  readonly view?: string;
  readonly parentViews?: readonly string[];
  readonly fragment?: string;
  readonly cutId?: string;
  readonly table?: string;
  readonly fields?: readonly string[];
  readonly relation?: string;
  readonly placement?: "server" | "client" | "split" | "local";
  readonly key?: string;
  readonly source?: DomSourceSpan;
}

export interface DomAttributionEntry {
  readonly tagName: string;
  readonly meta: DomAttributionMeta;
}

export interface DomAttributionChain {
  readonly target: string;
  readonly nearest: DomAttributionMeta;
  readonly chain: readonly DomAttributionEntry[];
  readonly resolved: Omit<DomAttributionMeta, "kind" | "label">;
}

const domMap = new WeakMap<Node, DomAttributionMeta>();

function describeNode(node: Node): string {
  if (node.nodeType === 1) {
    const el = node as Element;
    const rawClass =
      typeof el.className === "string"
        ? el.className
        : typeof el.getAttribute === "function"
          ? (el.getAttribute("class") ?? "")
          : "";
    const cls = rawClass.trim()
      ? `.${rawClass.trim().split(/\s+/).slice(0, 2).join(".")}`
      : "";
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}`;
  }
  return node.nodeType === 3 ? "#text" : node.nodeName.toLowerCase();
}

function fromBindingAttribution(b: DomBindingAttribution): DomAttributionMeta {
  const kind: DomAttributionMeta["kind"] =
    b.kind === "component"
      ? "component"
      : b.kind === "list"
        ? "list"
        : b.kind === "element"
          ? "element"
          : "binding";
  const safeFields = b.deps.filter((f) => typeof f === "string" && !isSensitiveTraceKey(f));
  const label = b.attrName ? `${b.kind}:${b.attrName}` : b.tag ? `<${b.tag}>` : b.kind;
  const binding = safeFields.length > 0 ? safeFields.join(", ") : b.bindingId;
  const source: DomSourceSpan | undefined =
    b.sourceSpan && typeof b.sourceSpan.file === "string"
      ? {
          file: b.sourceSpan.file,
          ...(b.sourceSpan.line !== undefined ? { line: b.sourceSpan.line } : {}),
          ...(b.sourceSpan.column !== undefined ? { column: b.sourceSpan.column } : {}),
        }
      : undefined;
  return {
    kind,
    label,
    binding,
    ...(b.componentName ? { component: b.componentName } : {}),
    ...(b.definitionId ? { view: b.definitionId } : {}),
    ...(safeFields.length > 0 ? { fields: safeFields } : {}),
    ...(source ? { source } : {}),
  };
}

export function registerDomAttribution(node: Node, meta: DomAttributionMeta): void {
  if (!node || typeof node !== "object") return;
  const prev = domMap.get(node);
  const safe = redactTraceValue(meta) as DomAttributionMeta;
  const sanitizedFields = Array.isArray(safe.fields)
    ? safe.fields.filter((f) => typeof f === "string" && !isSensitiveTraceKey(f))
    : undefined;
  const merged: DomAttributionMeta = {
    ...(prev ?? {}),
    ...safe,
    ...(sanitizedFields !== undefined ? { fields: sanitizedFields } : {}),
  };
  domMap.set(node, merged);
}

export function inspectDomNode(node: Node | null | undefined): DomAttributionChain | undefined {
  if (!node || typeof node !== "object") return undefined;
  const chain: DomAttributionEntry[] = [];
  const visited = new Set<Node>();
  let dataKey: string | undefined;
  let cur: Node | null = node;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    if (!dataKey && cur.nodeType === 1 && typeof (cur as Element).getAttribute === "function") {
      dataKey = (cur as Element).getAttribute("data-key") ?? undefined;
    }
    const explicit = domMap.get(cur);
    const binding = getDirectNodeAttribution(cur);
    const meta =
      explicit && binding
        ? { ...fromBindingAttribution(binding), ...explicit }
        : (explicit ?? (binding ? fromBindingAttribution(binding) : undefined));
    if (meta) chain.push({ tagName: describeNode(cur), meta });
    cur = cur.parentNode ?? ("host" in cur ? ((cur as ShadowRoot).host ?? null) : null);
  }
  if (chain.length === 0) return undefined;

  const resolved: Record<string, unknown> = {};
  const parentViews = new Set<string>();
  const fields = new Set<string>();
  const scalarKeys = [
    "binding",
    "component",
    "surface",
    "fragment",
    "cutId",
    "table",
    "relation",
    "placement",
    "key",
    "source",
  ] as const;

  for (const { meta: m } of chain) {
    for (const k of scalarKeys) if (resolved[k] === undefined && m[k] !== undefined) resolved[k] = m[k];
    if (m.view) {
      if (resolved.view === undefined) resolved.view = m.view;
      else if (m.view !== resolved.view) parentViews.add(m.view);
    }
    if (m.parentViews) for (const pv of m.parentViews) if (pv !== resolved.view) parentViews.add(pv);
    if (m.fields) for (const f of m.fields) fields.add(f);
  }
  if (resolved.key === undefined && dataKey) resolved.key = dataKey;
  if (parentViews.size > 0) resolved.parentViews = [...parentViews];
  if (fields.size > 0) resolved.fields = [...fields];

  return {
    target: describeNode(node),
    nearest: chain[0]!.meta,
    chain,
    resolved: resolved as DomAttributionChain["resolved"],
  };
}

/* -------------------------------------------------------------------------- */
/* Structured Client State Explainer                                          */
/* -------------------------------------------------------------------------- */

export type ExplainQuery =
  | { readonly kind: "row-disappeared"; readonly table: string; readonly key: string; readonly view?: string }
  | { readonly kind: "why-not-updated"; readonly view: string; readonly field?: string; readonly key?: string }
  | { readonly kind: "why-refetched"; readonly view: string };

export type ExplainConfidence = "observed" | "inferred" | "unknown";

export interface ExplainStep {
  readonly stage: string;
  readonly confidence: ExplainConfidence;
  readonly detail: string;
  readonly eventId?: string;
  readonly traceId?: string;
}

export interface ExplainResult {
  readonly query: ExplainQuery;
  readonly summary: string;
  readonly confidence: ExplainConfidence;
  readonly causes: readonly string[];
  readonly steps: readonly ExplainStep[];
  readonly unknownReasons: readonly string[];
}

const ownData = <T>(obj: object, prop: string): T | undefined => {
  const d = Object.getOwnPropertyDescriptor(obj, prop);
  return d && "value" in d ? (d.value as T) : undefined;
};

const addStep = (
  steps: ExplainStep[],
  stage: string,
  confidence: ExplainConfidence,
  detail: string,
  ev?: TraceEvent,
): void => {
  steps.push({ stage, confidence, detail, ...(ev ? { eventId: ev.eventId, traceId: ev.traceId } : {}) });
};

export function explainClientState(
  snapshot: DevtoolsInspectSnapshot,
  events: readonly TraceEvent[],
  query: ExplainQuery,
): ExplainResult {
  const steps: ExplainStep[] = [];
  const causes: string[] = [];
  const unknownReasons: string[] = [];

  if (query.kind === "row-disappeared") {
    const rowEvents = events.filter(
      (ev) =>
        (ev.definitionId === query.table || ev.meta?.table === query.table) &&
        (ev.instanceId === query.key || ev.meta?.key === query.key),
    );
    const cuts = snapshot.activeCuts.filter((c) => (query.view ? c.view === query.view : c.plan.root === query.table));
    const cutNames = new Set(cuts.map((c) => c.view));
    const derived = (snapshot.derivedViews ?? []).filter(
      (d) => (query.view && d.name === query.view) || d.sources.some((s) => cutNames.has(s) || s === query.table),
    );

    let sawDelete = false;
    let sawWrite = false;
    let sawReject = false;
    let sawConflict = false;
    let sawAck = false;

    for (const ev of rowEvents) {
      const op = typeof ev.meta?.op === "string" ? ev.meta.op : "write";
      if (ev.kind === "write" || ev.kind === "send") {
        sawWrite = true;
        if (op === "delete") sawDelete = true;
        addStep(
          steps,
          ev.kind === "write" ? "optimistic-write" : "mutation-send",
          "observed",
          `${ev.kind === "write" ? "Optimistic" : "Sent"} ${op} on ${query.table}:${query.key}.`,
          ev,
        );
      } else if (ev.kind === "reject") {
        sawReject = true;
        const conflict = Boolean(ev.meta?.conflict) || ev.meta?.errorTag === "IvmConflictError";
        if (conflict) sawConflict = true;
        addStep(
          steps,
          conflict ? "version-conflict" : "server-reject",
          "observed",
          `Server rejected ${query.table}:${query.key}${conflict ? " (version conflict)" : ""}; rolled back.`,
          ev,
        );
      } else if (ev.kind === "ack" || ev.kind === "commit") {
        sawAck = true;
        addStep(steps, "server-ack", "observed", `Server acknowledged ${op} on ${query.table}:${query.key}.`, ev);
      }
    }

    const pending = snapshot.pendingMutations.find((m) => m.table === query.table && m.key === query.key);
    if (pending) {
      causes.push("pending-optimistic-write");
      addStep(steps, "in-flight", "observed", `Pending ${pending.op} (#${pending.clientSeq}) awaiting ack.`);
    }

    const deltas = events.filter(
      (ev) =>
        (ev.kind === "delta" || ev.kind === "reconcile") &&
        (cutNames.has(ev.definitionId) || (query.view && ev.definitionId === query.view)),
    );
    if (deltas.length > 0) {
      const last = deltas[deltas.length - 1]!;
      addStep(
        steps,
        last.kind === "reconcile" ? "reconcile" : "authoritative-delta",
        "observed",
        `Observed ${last.kind} on "${last.definitionId}" (${last.rowsOut ?? last.rowsIn ?? 0} changes).`,
        last,
      );
    }

    if (sawConflict) causes.push("conflict-rollback");
    else if (sawReject) causes.push("rejected-rollback");
    if (sawDelete) causes.push("row-deleted");

    const observed = sawWrite || sawReject || sawAck || Boolean(pending) || deltas.length > 0;
    if (derived.length > 0 && observed && !sawReject && !sawConflict && !sawDelete) {
      causes.push("client-filter-membership");
      addStep(
        steps,
        "filter-membership",
        "inferred",
        `Derived view(s) ${derived.map((d) => d.name).join(", ")} filter locally; field change can exclude ${query.table}:${query.key}.`,
      );
    }
    for (const c of cuts) {
      if (c.plan.server.limit) {
        unknownReasons.push(`View "${c.view}" has server limit ${c.plan.server.limit.count}; ordering shifts can move rows outside the window.`);
      }
    }

    if (!observed) {
      causes.push("unknown-or-outside-trace-window");
      unknownReasons.push(`No write, rejection, or delta observed for ${query.table}:${query.key} in current trace window.`);
      return {
        query,
        summary: `Unknown: no observed events explain why ${query.table}:${query.key} disappeared.`,
        confidence: "unknown",
        causes,
        steps,
        unknownReasons,
      };
    }

    const summary = sawConflict
      ? `${query.table}:${query.key} disappeared after a version conflict rolled back the optimistic write.`
      : sawReject
        ? `${query.table}:${query.key} disappeared after the server rejected the mutation and rolled back.`
        : sawDelete
          ? `${query.table}:${query.key} was deleted${sawAck ? " (acknowledged)" : " (pending)"}.`
          : sawWrite && derived.length > 0
            ? `${query.table}:${query.key} changed locally and likely exited filter on ${derived.map((d) => d.name).join(", ")}.`
            : `Observed activity on ${query.table}:${query.key}; removal membership inferred from deltas.`;

    return { query, summary, confidence: "observed", causes, steps, unknownReasons };
  }

  if (query.kind === "why-not-updated") {
    const cut = snapshot.activeCuts.find((c) => c.view === query.view);
    const derived = (snapshot.derivedViews ?? []).find((d) => d.name === query.view);
    const localTable =
      snapshot.localTableDetails?.find((t) => t.name === query.view) ??
      (query.view in snapshot.localTables
        ? { name: query.view, rows: snapshot.localTables[query.view]!, singleton: false }
        : undefined);
    const viewEvs = events.filter((ev) => ev.definitionId === query.view || ev.meta?.view === query.view);

    if (snapshot.status && (!snapshot.status.online || snapshot.status.queuedMutations > 0)) {
      causes.push("offline-queue-waiting");
      addStep(
        steps,
        "offline-queue",
        "observed",
        `Client is ${snapshot.status.online ? "online" : "offline"} with ${snapshot.status.queuedMutations} queued mutation(s).`,
      );
    }
    const pending = query.key
      ? snapshot.pendingMutations.filter((m) => m.key === query.key)
      : snapshot.pendingMutations;
    if (pending.length > 0) {
      causes.push("pending-write-in-flight");
      addStep(steps, "pending-mutations", "observed", `${pending.length} pending write(s) awaiting ack.`);
    }

    const rejected = events.filter((ev) => {
      if (ev.kind !== "reject") return false;
      if (query.key) return ev.instanceId === query.key || ev.meta?.key === query.key;
      if (ev.meta?.eventType === "action:ack") return true;
      const rootTable = cut?.plan.root;
      return (
        ev.definitionId === query.view ||
        (rootTable !== undefined && (ev.definitionId === rootTable || ev.meta?.table === rootTable))
      );
    });
    if (rejected.length > 0) {
      const lastRej = rejected[rejected.length - 1]!;
      const isAction = lastRej.meta?.eventType === "action:ack";
      const tag = typeof lastRej.meta?.errorTag === "string" ? ` (${lastRej.meta.errorTag})` : "";
      causes.push(isAction ? "action-rejected" : "mutation-rejected");
      addStep(
        steps,
        isAction ? "action-reject" : "mutation-reject",
        "observed",
        `${isAction ? "Action" : "Mutation"} "${lastRej.definitionId}" was rejected by the server${tag}.`,
        lastRej,
      );
    }

    if (!cut && !derived && !localTable) {
      const disp = [...viewEvs].reverse().find((e) => e.kind === "dispose");
      causes.push(disp ? "view-disposed-or-parked" : "view-not-mounted");
      addStep(
        steps,
        "view-lifecycle",
        "observed",
        disp ? `View "${query.view}" was disposed or parked.` : `View "${query.view}" is not actively mounted.`,
        disp,
      );
    } else if (cut && !cut.stats.active) {
      causes.push("view-inactive");
      addStep(steps, "view-lifecycle", "observed", `Cut "${cut.cutId}" is inactive.`);
    } else if (localTable && !cut && !derived) {
      addStep(
        steps,
        "local-table",
        "observed",
        `"${query.view}" is a local ${localTable.singleton ? "singleton" : "table"} (${localTable.rows} row(s)); updates synchronously on client writes.`,
      );
    }

    if (query.field) {
      let projected = cut
        ? (ownData<readonly string[]>(cut.plan, "projectedFields") ?? ownData<readonly string[]>(cut.plan, "select"))
        : undefined;
      if (!projected && cut) {
        const ownRows = ownData<readonly unknown[]>(cut, "sampleRows");
        const first = ownRows?.[0];
        if (first && typeof first === "object" && !Array.isArray(first)) {
          projected = Object.getOwnPropertyNames(first);
        }
      }
      if (!projected) projected = [...viewEvs].reverse().find((e) => e.fields?.length)?.fields;

      if (projected) {
        if (!projected.includes(query.field)) {
          causes.push("field-not-projected");
          addStep(steps, "projection", "observed", `Field "${query.field}" is not projected by "${query.view}".`);
        } else {
          addStep(steps, "projection", "observed", `Field "${query.field}" is projected by "${query.view}".`);
        }
      } else {
        unknownReasons.push(`Projected fields for "${query.view}" unavailable without evaluating lazy getters.`);
      }
    }

    if (derived) {
      causes.push("client-filter-active");
      addStep(steps, "derived-view", "inferred", `"${query.view}" derives locally from [${derived.sources.join(", ")}].`);
    }
    if (cut?.plan.server.limit) {
      unknownReasons.push(
        `View "${query.view}" has server limit ${cut.plan.server.limit.count}; rows outside this window or unauthorized are unknown.`,
      );
    }
    if ((cut || derived) && !viewEvs.some((e) => e.kind === "delta" || e.kind === "reconcile" || e.meta?.eventType === "cut:params")) {
      addStep(steps, "network-deltas", "observed", `No server deltas or param updates observed for "${query.view}".`);
      unknownReasons.push(`Outside window or unknown: no server update reached "${query.view}".`);
    }
    if (causes.length === 0) causes.push("outside-window-or-unknown");

    const primary = causes[0]!;
    const summary =
      primary === "offline-queue-waiting"
        ? `"${query.view}" has not synced because the client is offline or has queued writes.`
        : primary === "action-rejected" || primary === "mutation-rejected"
          ? `"${query.view}" did not update because a server ${primary === "action-rejected" ? "action" : "mutation"} was rejected.`
          : primary === "field-not-projected"
            ? `"${query.view}" did not update because "${query.field}" is not projected.`
            : primary === "view-disposed-or-parked" || primary === "view-not-mounted" || primary === "view-inactive"
              ? `"${query.view}" did not update because it is not actively mounted.`
              : primary === "client-filter-active"
                ? `"${query.view}" is filtered/derived locally.`
                : `No client blocker found for "${query.view}": outside this window or unknown.`;

    const confidence: ExplainConfidence =
      causes.length === 1 && primary === "outside-window-or-unknown"
        ? "unknown"
        : steps.some((s) => s.confidence === "observed")
          ? "observed"
          : "inferred";
    return { query, summary, confidence, causes, steps, unknownReasons };
  }

  // query.kind === "why-refetched"
  const rel = events.filter(
    (ev) => ev.definitionId === query.view || ev.meta?.view === query.view || ev.meta?.eventType === "session:reset",
  );
  let mounts = 0;
  let preloads = 0;
  let disposes = 0;
  let paramChanges = 0;
  let resets = 0;

  for (const ev of rel) {
    if (ev.meta?.eventType === "session:reset") {
      resets++;
      addStep(steps, "session-reset", "observed", "Session reset cleared caches and resubscribed views.", ev);
    } else if (ev.kind === "hydrate" || (ev.kind === "bind" && ev.meta?.fromPreload === true)) {
      preloads++;
      addStep(steps, "preload-reuse", "observed", `"${query.view}" reused a preloaded/parked cut.`, ev);
    } else if (ev.kind === "bind") {
      mounts++;
      addStep(steps, "cut-mount", "observed", `Fresh subscription mounted for "${query.view}".`, ev);
    } else if (ev.kind === "derive" && ev.meta?.eventType === "cut:params") {
      paramChanges++;
      addStep(steps, "params-changed", "observed", `Parameters changed on "${query.view}".`, ev);
    } else if (ev.kind === "dispose") {
      disposes++;
      addStep(steps, "cut-dispose", "observed", `"${query.view}" was disposed.`, ev);
    }
  }

  if (resets > 0) causes.push("session-reset");
  if (paramChanges > 0) causes.push("params-changed");
  if (disposes > 0 && mounts > 0) causes.push("remounted-after-dispose");
  if (mounts > 1 && disposes === 0) causes.push("duplicate-mount");
  if (preloads > 0 && mounts === 0 && paramChanges === 0 && resets === 0) causes.push("reused-preload");
  if (causes.length === 0 && mounts === 1) causes.push("initial-mount");

  if (steps.length === 0) {
    causes.push("no-fetch-events-observed");
    unknownReasons.push(`No mount, param-change, or dispose events for "${query.view}" in trace buffer.`);
    return {
      query,
      summary: `Unknown: no fetch lifecycle events observed for "${query.view}".`,
      confidence: "unknown",
      causes,
      steps,
      unknownReasons,
    };
  }

  const summary = causes.includes("reused-preload")
    ? `"${query.view}" did not refetch: it reused a preloaded/parked cut.`
    : causes.includes("params-changed")
      ? `"${query.view}" refetched because parameters changed (${paramChanges}x).`
      : causes.includes("session-reset")
        ? `"${query.view}" refetched after session:reset.`
        : causes.includes("remounted-after-dispose")
          ? `"${query.view}" refetched after dispose (${disposes}x) + fresh mount.`
          : causes.includes("duplicate-mount")
            ? `"${query.view}" mounted ${mounts}x without disposal.`
            : `"${query.view}" performed a single initial mount.`;

  return { query, summary, confidence: "observed", causes, steps, unknownReasons };
}

/* -------------------------------------------------------------------------- */
/* Vite DevTools Kit Read-Only Protocol Host Adapter                          */
/* -------------------------------------------------------------------------- */

export interface ViteDevtoolsSnapshot {
  readonly version: 1;
  readonly generation: number;
  readonly cursor: TraceCursor;
  readonly capabilities: readonly string[];
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly profile: TraceProfileSummary;
}

export interface ViteDevtoolsAdapter {
  readonly version: 1;
  snapshot(): ViteDevtoolsSnapshot;
  subscribeFrom(cursor: TraceCursor | number | undefined, listener: (batch: TraceBatch) => void): () => void;
  inspectNode(node: Node | null): DomAttributionChain | undefined;
  explain(query: ExplainQuery): ExplainResult;
  startProfiling(): void;
  stopProfiling(): TraceProfileSummary;
  exportRedactedTrace(): RedactedTraceExport;
  dispose(): void;
}

const ADAPTER_CAPABILITIES = [
  "trace-v1",
  "cursor-stream",
  "redacted-export",
  "dom-attribution",
  "explain-v1",
  "profiler",
] as const;

export function createViteDevtoolsAdapter(
  client: DevtoolsClientLike,
  externalRecorder?: TraceRecorder,
): ViteDevtoolsAdapter {
  const ownsRecorder = !externalRecorder;
  const recorder = externalRecorder ?? createTraceRecorder(client);
  const adapterUnsubs = new Set<() => void>();
  let disposed = false;

  return {
    version: 1,
    snapshot() {
      const cur = recorder.cursor();
      return {
        version: 1,
        generation: cur.generation,
        cursor: cur,
        capabilities: ADAPTER_CAPABILITIES,
        snapshot: (redactTraceValue(client.inspect()) ?? {}) as Readonly<Record<string, unknown>>,
        profile: recorder.getProfileSummary(),
      };
    },
    subscribeFrom(c, l) {
      if (disposed) return () => {};
      const unsub = recorder.subscribeFrom(c, l);
      let active = true;
      const wrappedUnsub = () => {
        if (!active) return;
        active = false;
        adapterUnsubs.delete(wrappedUnsub);
        unsub();
      };
      adapterUnsubs.add(wrappedUnsub);
      return wrappedUnsub;
    },
    inspectNode: (node) => inspectDomNode(node),
    explain: (query) =>
      explainClientState(
        client.inspect(),
        recorder.getEventsSince({ generation: recorder.cursor().generation, seq: 0 }).events,
        query,
      ),
    startProfiling: () => recorder.startProfiling(),
    stopProfiling: () => recorder.stopProfiling(),
    exportRedactedTrace: () => recorder.exportRedactedTrace(),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unsub of [...adapterUnsubs]) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
      adapterUnsubs.clear();
      if (ownsRecorder) recorder.dispose();
    },
  };
}
