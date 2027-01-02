import { AsyncResult, type DeltaFrame } from "@doeixd/uivm-core";
import type { IvmClient } from "../client.js";
import type { Params } from "../plan.js";
import type { ClientMessage, Transport } from "../transport.js";
import type { BundleDefinition } from "./define-bundle.js";
import { wrapTransport } from "./wrap.js";

type Subscribe = Extract<ClientMessage, { type: "subscribe" }>;
type Pending = {
  parent: Subscribe;
  scope: string | number;
  timer: ReturnType<typeof setTimeout>;
};

/** One optional live child per foreground list subscription. The server owns
 * the choice of keys. Only its confirmed initial frame admits a cache entry. */
export function createBundleClient(
  definition: BundleDefinition,
  options: {
    enabled?: (params: Params) => boolean;
    /** Favor an intended member when only some complete threads will fit. */
    selected?: (params: Params) => string | number | undefined;
    ttlMs?: number;
    timeoutMs?: number;
  } = {},
) {
  const { list, detail, scope, detailScope, id, first, maxBytes } = definition;
  const { ttlMs = 120_000, timeoutMs = 10_000 } = options;
  for (const n of [ttlMs, timeoutMs]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw new RangeError("Invalid bundle timing");
  }
  const pending = new Map<string, Pending>();
  let client: IvmClient | undefined;
  let inner: Transport | undefined;
  let adopting: string | undefined;
  let disposed = false;
  function take(cutId: string) {
    const item = pending.get(cutId);
    if (item) {
      clearTimeout(item.timer);
      pending.delete(cutId);
    }
    return item;
  }
  function release(cutId: string, parent: Subscribe) {
    try {
      inner?.send({ type: "unsubscribe", cutId, ...(parent.clientId && { clientId: parent.clientId }) });
    } catch { /* Connection teardown also releases the server lease. */ }
  }
  function clear(parentId?: string) {
    for (const [key, { parent }] of pending) {
      if (parentId === undefined || parent.cutId === parentId) {
        take(key);
        release(key, parent);
      }
    }
  }
  function paramsFor(frame: DeltaFrame, group: Pending) {
    if (frame.hasMore || frame.paramEpoch || !frame.deltas.length) return;
    const keys = new Set<string | number>();
    for (const delta of frame.deltas) {
      if (delta.weight !== 1 || !AsyncResult.isSuccess(delta.value) || delta.value.waiting) return;
      if (delta.path.length !== 1) continue;
      const row = delta.value.value as Record<string, unknown>;
      const key = row?.[id.serverColumn];
      if ((typeof key !== "string" && typeof key !== "number") || String(key) !== delta.path[0] ||
          row[detailScope.serverColumn] !== group.scope || keys.has(key) || keys.size >= first) return;
      keys.add(key);
    }
    const includes = definition.detail.plan.server.includes;
    for (const delta of frame.deltas) {
      if (delta.path.length === 1) continue;
      const child = includes.find(c => c.field === delta.path[1]);
      if (!child || delta.path.length !== 3 || !AsyncResult.isSuccess(delta.value)) return;
      const row = delta.value.value as Record<string, unknown>;
      const parent = row?.[child.childColumn];
      if ((typeof parent !== "number" && typeof parent !== "string") ||
          !keys.has(parent) || String(parent) !== delta.path[0]) return;
    }
    if (keys.size) return { [id.key]: [...keys], [detailScope.key]: [group.scope] };
  }
  return {
    wrap<T extends Transport>(transport: T) {
      if (inner) throw new Error("Use one bundle binding per transport");
      inner = transport;
      return wrapTransport(transport, {
        send(msg, forward) {
          // The server already owns this subscription. Suppress only the
          // synchronous mount echo, never a reconnect or subsequent update.
          if (msg.type === "subscribe" && msg.cutId === adopting) return;
          if (msg.type === "unsubscribe" || msg.type === "updateParams") clear(msg.cutId);
          if (disposed || msg.type !== "subscribe" || msg.view !== list.name || msg.bundle ||
              msg.planFingerprint || msg.projectionReuse || msg.window || msg.paramEpoch ||
              msg.priority === "idle" || msg.priority === "background" || pending.size >= 4 ||
              globalThis.document?.hidden || !globalThis.crypto?.randomUUID ||
              (globalThis.navigator as Navigator & { connection?: { saveData?: boolean } })?.connection?.saveData ||
              options.enabled?.(msg.params) === false) return forward(msg);
          const values = msg.params[scope.key];
          const value = values?.[0];
          if (values?.length !== 1 || (typeof value !== "string" && typeof value !== "number")) return forward(msg);
          if ([...pending.values()].some(item => item.scope === value)) return forward(msg);
          const selected = options.selected?.(msg.params);
          const cutId = "bundle:" + crypto.randomUUID();
          const timer = setTimeout(() => {
            if (take(cutId)) release(cutId, msg);
          }, timeoutMs);
          pending.set(cutId, { parent: msg, scope: value, timer });
          try {
            forward({ ...msg, bundle: { cutId, detail: detail.name, first, maxBytes,
              ...(selected === undefined ? {} : { selected }) } });
          } catch (error) {
            take(cutId);
            throw error;
          }
        },
        receive(msg, forward) {
          if (msg?.type !== "frame") return forward(msg);
          const frame: DeltaFrame = msg.frame;
          if (frame.cutId === "@resync") clear();
          const group = take(frame.cutId);
          if (!group) return forward(msg);
          const params = paramsFor(frame, group);
          if (!params || !client || disposed) return release(frame.cutId, group.parent);
          // Use the normal mirror, nested include reconciliation and bounded
          // parked cache. The independent exact view remains the write owner.
          adopting = frame.cutId;
          let mounted;
          try {
            mounted = client.mount(detail, { params, cutId: frame.cutId });
          } catch {
            return release(frame.cutId, group.parent);
          } finally {
            adopting = undefined;
          }
          try {
            forward(msg);
            if (mounted.loading() || disposed) mounted.dispose();
            else client.park(mounted, { ttlMs });
          } catch (error) {
            mounted.dispose();
            throw error;
          }
        },
        close() { disposed = true; clear(); },
      });
    },
    bind(owner: IvmClient) {
      if (disposed || client) throw new Error("Use one bundle binding per client");
      client = owner;
      const stop = owner.subscribeEvents(event => {
        if (event.type === "session:reset") clear();
      });
      owner.onDispose(() => { disposed = true; stop(); clear(); client = undefined; });
    },
    /** Passive, bounded check of the current page, including exact reads
     * acquired since the first frame. Never infer absence from a missing key. */
    inspect<K extends string | number>(scopeValue: string | number, orderedKeys: readonly K[]) {
      if (!client || disposed) throw new Error("Bind a live client before inspecting bundle coverage");
      const ready: K[] = [], empty: K[] = [], missing: K[] = [];
      const count = Math.min(first, list.plan.client.limit?.count ?? first);
      for (const key of new Set(orderedKeys.slice(0, count))) {
        const read = client.coverage(detail, { [detailScope.key]: scopeValue, [id.key]: key });
        if (read.freshness === "live" && read.source === "exact" && read.state === "empty") empty.push(key);
        else if (read.editable && (read.source === "exact" || read.source === "batch") && !read.missing.length) ready.push(key);
        else missing.push(key);
      }
      return { ready, empty, missing };
    },
    cancelPending: () => clear(),
  };
}
