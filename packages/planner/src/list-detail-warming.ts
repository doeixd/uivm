import { observeReactive, type LiveStream } from "@doeixd/uivm-core";
import type { IvmClient, MountedView } from "./client.js";
import type { ListDetailDef } from "./list-detail.js";
import type { ViewDef } from "./query.js";
import type { PreloadHandle, Priority } from "./scheduler.js";
import type { ViewRowOf } from "./surface.js";
import { observers as warmObservers } from "./warming-signals.js";

type Direction = -1 | 1;
type Query = Readonly<Record<string, unknown>>;
const gestures = ["hover", "focus", "touch"] as const;
type Intent = typeof gestures[number];
type Reason = Intent | "adjacent" | "predicted" | "small-list" | "viewport";
type TimedIntent = { readonly id: string; readonly since: number };
type WindowPolicy = { readonly settleMs: number; readonly chunkSize: number; readonly maxRows: number };

export interface WarmPolicy {
  readonly ahead?: number;
  readonly hoverMs?: number;
  readonly focus?: boolean;
  readonly adjacent?: number;
  readonly list?: {
    readonly nearEnd?: { readonly rows: number; readonly prefetchMore: number };
    readonly window?: WindowPolicy;
  };
  readonly detail?: {
    /** After settling, preload individual details only for a fully loaded small list. */
    readonly smallList?: { readonly maxRows: number; readonly settleMs: number };
    readonly hover?: { readonly dwellMs: number };
    readonly focus?: boolean;
    /** Pass intersecting keys to visible(). Explicit gestures take precedence. */
    readonly viewport?: { readonly settleMs: number };
    readonly touch?: { readonly visible: number; readonly settleMs: number };
    readonly adjacent?: {
      readonly priority?: WarmRequest["priority"];
      readonly before: number;
      readonly after: number;
      readonly extraInDirection?: number;
      readonly decayMs?: number;
    };
    /** Reserved for a transport with an enforceable byte ceiling. Never issued speculatively today. */
    readonly bulk?: WindowPolicy & {
      readonly view: ViewDef<any, any>;
      readonly params: (params: Readonly<Record<string, string>>) => Query;
      readonly enabled: "opt-in";
    };
  };
  readonly retain?: { readonly ttlMs?: number; readonly handoffMs?: number };
  readonly budget?: {
    readonly concurrent?: number;
    readonly maxDetailLeases?: number;
    readonly maxBufferedBytes?: number;
    readonly respectSaveData?: boolean;
    readonly pauseWhenHidden?: boolean;
  };
}

export function defineWarmPolicy<const T extends WarmPolicy>(policy: T): T {
  return policy;
}

export interface WarmPolicyInput {
  readonly now: number;
  readonly order: readonly string[];
  /** Optional precomputed position in this order snapshot. */
  readonly activeIndex?: number;
  readonly active?: string;
  readonly direction?: { readonly delta: Direction; readonly since: number };
  readonly intents?: Partial<Record<Intent, TimedIntent>>;
  readonly visible?: {
    readonly ids: readonly string[];
    readonly since: number;
    /** Rows retained on screen while newly visible rows settle. */
    readonly retained?: readonly string[];
  };
  readonly blockedUntil?: number;
  readonly listSince?: number;
  /** Unfiltered parent size, absent until the entire list is confirmed. */
  readonly completeListSize?: number;
}

export interface WarmRequest {
  readonly id: string;
  readonly priority: "background" | "user-visible";
  readonly reasons: readonly Reason[];
}

export interface WarmDecision {
  readonly requests: readonly WarmRequest[];
  readonly wakeAt?: number;
  readonly prefetchMore?: number;
  readonly window?: WindowPolicy;
}

function count(n: number | undefined, fallback = 0): number {
  return n === undefined ? fallback : Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

type Interest = { priority: WarmRequest["priority"]; reasons: Reason[] };
function include(interest: Interest, priority: Interest["priority"], reason: Reason) {
  if (!interest.reasons.includes(reason)) interest.reasons.push(reason);
  if (priority === "user-visible") interest.priority = priority;
}

/** Pure and clock-independent. One request per key even if multiple gestures overlap. */
export function evaluateWarmPolicy(policy: WarmPolicy, input: WarmPolicyInput): WarmDecision {
  const { order, active, now, intents, visible, direction, completeListSize, listSince } = input;
  const { detail } = policy;
  if (input.blockedUntil !== undefined && now < input.blockedUntil) {
    return { requests: [], wakeAt: input.blockedUntil };
  }
  const max = count(policy.budget?.maxDetailLeases, 8);
  const wants = new Map<string, Interest & { id: string }>();
  let wakeAt: number | undefined;
  const due = (at: number) => {
    if (at <= now) return true;
    wakeAt = Math.min(wakeAt ?? Infinity, at);
    return false;
  };
  const add = (id: string | undefined, reason: Reason, priority: WarmRequest["priority"]) => {
    if (id === undefined || id === active) return;
    const existing = wants.get(id);
    if (existing) include(existing, priority, reason);
    else if (wants.size < max) wants.set(id, { id, priority, reasons: [reason] });
  };

  if (intents?.focus && (detail?.focus ?? policy.focus)) add(intents.focus.id, "focus", "user-visible");
  const hoverMs = detail?.hover?.dwellMs ?? policy.hoverMs;
  if (intents?.hover && hoverMs !== undefined && due(intents.hover.since + count(hoverMs))) {
    add(intents.hover.id, "hover", "user-visible");
  }
  const touch = detail?.touch;
  if (touch && intents?.touch) add(intents.touch.id, "touch", "user-visible");

  const adjacent = detail?.adjacent;
  const at = active === undefined ? -1 : input.activeIndex ?? order.indexOf(active);
  if (at >= 0 && (adjacent || policy.adjacent)) {
    const priority = adjacent?.priority ?? "background";
    const before = count(adjacent?.before ?? policy.adjacent);
    const after = count(adjacent?.after ?? policy.adjacent);
    if (direction && !due(direction.since + count(adjacent?.decayMs, 2500))) {
      const forward = direction.delta === 1;
      const opposite = forward ? Math.min(before, at) : Math.min(after, order.length - at - 1);
      const extent = Math.min(Math.max(1, max - opposite), (forward ? after : before) + count(adjacent?.extraInDirection));
      for (let i = 1; i <= Math.min(extent, max, order.length); i++) {
        add(order[at + direction.delta * i], "predicted", i === 1 ? "user-visible" : priority);
      }
    }
    for (let i = 1; i <= Math.min(Math.max(before, after), max, order.length); i++) {
      if (i <= before) add(order[at - i], "adjacent", priority);
      if (i <= after) add(order[at + i], "adjacent", priority);
    }
  }
  const viewport = detail?.viewport;
  const visibility = viewport ?? touch;
  if (visibility && visible?.ids.length) {
    const ids = due(visible.since + count(visibility.settleMs)) ? visible.ids : visible.retained ?? [];
    const limit = viewport ? max : count(touch?.visible);
    for (const id of ids.slice(0, limit)) add(id, viewport ? "viewport" : "touch", "background");
  }
  const small = detail?.smallList;
  if (small && completeListSize && completeListSize <= count(small.maxRows) && order.length <= completeListSize &&
      listSince !== undefined && due(listSince + count(small.settleMs))) {
    for (const id of order) {
      if (wants.size >= max) break;
      add(id, "small-list", "background");
    }
  }
  const near = policy.list?.nearEnd ?? (policy.ahead ? { rows: 8, prefetchMore: policy.ahead } : undefined);
  const nearEnd = near && near.rows > 0 && (at >= order.length - near.rows && at >= 0 ||
    visible?.ids.some(id => order.includes(id, -count(near.rows))));
  const window = policy.list?.window;
  const ready = window && listSince !== undefined && due(listSince + count(window.settleMs));
  return {
    requests: [...wants.values()],
    wakeAt,
    prefetchMore: nearEnd ? count(near.prefetchMore) : undefined,
    window: ready ? window : undefined,
  };
}

export interface ListDetailRouter {
  readonly __routes?: object;
  href(...args: any[]): string;
  navigate(...args: any[]): void;
}

type RouteId<R> = R extends { readonly __routes?: infer Registry }
  ? keyof NonNullable<Registry> & string extends never ? string : keyof NonNullable<Registry> & string
  : string;
type QueryInput = Query | (() => Query);

export interface BindListDetailOptions<Row, Router extends ListDetailRouter = ListDetailRouter> {
  readonly list: MountedView<Row>;
  readonly order?: () => readonly string[];
  /** Supply the displayed stream for versioned order invalidation, e.g. a filtered view's rows. */
  readonly orderSource?: Pick<LiveStream<any>, "keys" | "subscribe"> & { orderVersion?(): number };
  readonly router?: Router;
  readonly route?: RouteId<Router>;
  readonly query?: QueryInput;
  readonly key?: (row: Row) => string;
  readonly onDispose?: () => void;
}

export interface ListDetailBinding<Row> {
  intent(target: string | Row, kind?: Intent): void;
  cancelIntent(id?: string, kind?: Intent): void;
  active(id?: string): void;
  visible(ids: readonly string[]): void;
  direction(delta: Direction): void;
  /** Acquire the destination before custom navigation. True allows an immediate shell. */
  prepare(target: string | Row): boolean;
  open(target: string | Row, options?: { query?: QueryInput }): boolean;
  step(delta: Direction): boolean;
  link(row: Row | (() => Row), options?: { query?: QueryInput }): {
    href(): string;
    onPointerEnter(event: PointerEvent): void;
    onPointerLeave(): void;
    onFocus(): void;
    onBlur(): void;
    onClick(event: MouseEvent): void;
  };
  inspect(): {
    readonly leases: readonly { jobId: string; priority: Priority; reasons: readonly Reason[] }[];
    readonly blocked?: string;
  };
  clear(options?: { cooldownMs?: number }): void;
  dispose(): void;
}


type Lease = {
  readonly handle: PreloadHandle;
  priority: WarmRequest["priority"];
  reasons: readonly Reason[];
};

const pending = (state: string) => state === "running" || state === "queued" || state === "suspended";

const cooldowns = new WeakMap<IvmClient, WeakMap<ViewDef<any, any>, number>>();

function canonicalKey(params: Query): string {
  return JSON.stringify(Object.keys(params).sort().map(k => [k, params[k]]),
    (_, value) => typeof value === "bigint" ? { bigint: String(value) } : value);
}

/** One owner of policy demand. Physical cuts, promotion and retention live in the shared scheduler. */
export function bindListDetail<
  L extends ViewDef<any, any>,
  D extends ViewDef<any, any>,
  P extends object,
  Router extends ListDetailRouter = ListDetailRouter,
>(
  client: IvmClient,
  definition: ListDetailDef<L, D, P>,
  options: BindListDetailOptions<ViewRowOf<L>, Router>,
  handoff?: (row: ViewRowOf<L>) => { eligible: boolean; release: () => void },
): ListDetailBinding<ViewRowOf<L>> {
  type Row = ViewRowOf<L>;
  const { list, router, route } = options;
  const policy = definition.warm || undefined;
  const browser = typeof document !== "undefined" &&
    !(globalThis as Record<PropertyKey, unknown>)[Symbol.for("uivm.ssr.active")];
  const connection = (globalThis.navigator as Navigator & { connection?: EventTarget & { saveData?: boolean } })?.connection;
  const order = options.order ?? (() => list.rows.keys());
  const orderSource: BindListDetailOptions<Row>["orderSource"] =
    options.orderSource ?? (options.order ? undefined : list.rows);
  let cachedOrder: { version: number; ids: readonly string[]; positions: Map<string, number> } | undefined;
  function snapshot() {
    const version = orderSource?.orderVersion?.();
    if (version !== undefined && cachedOrder?.version === version) return cachedOrder;
    const ids = order();
    const positions = new Map<string, number>();
    ids.forEach((id, i) => positions.set(id, i));
    const next = { version: version ?? 0, ids, positions };
    if (version !== undefined) cachedOrder = next;
    return next;
  }
  const rowFor = (target: Row | string): Row | undefined => typeof target === "string" ? list.value(target) : target;
  const keyFor = (target: Row | string): string | undefined => {
    if (typeof target === "string") return target;
    if (options.key) return options.key(target);
    const value = (target as Query)[definition.list.plan.rootKeyColumn];
    return value == null ? undefined : String(value);
  };
  const ttlMs = count(policy?.retain?.ttlMs, 30_000);
  const handoffMs = count(policy?.retain?.handoffMs, 15_000);
  const concurrency = count(policy?.budget?.concurrent, 2);
  const intents: Partial<Record<Intent, TimedIntent>> = {};
  const leases = new Map<string, Lease>();
  const watched = new Set<string>();
  let disposed = false;
  let active: string | undefined;
  let direction: WarmPolicyInput["direction"];
  let visible: WarmPolicyInput["visible"];
  let blockedUntil = cooldowns.get(client)?.get(definition.detail) ?? 0;
  let listSince = Math.max(Date.now(), blockedUntil);
  let source = canonicalKey(list.params());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let windowLease: PreloadHandle | undefined;
  let stopWaiting: (() => void) | undefined;
  let confirmationQueued = false;
  function checkConfirmation() {
    confirmationQueued = false;
    if (stopWaiting && list.coverage().complete) reconcile();
  }
  function stopWaitingForList() {
    stopWaiting?.();
    stopWaiting = undefined;
  }
  let prefetchedAt: number | undefined;
  let blocked: string | undefined;

  function cancelAll(reason: string) {
    cachedOrder = undefined;
    watched.clear();
    clearTimeout(timer);
    stopWaitingForList();
    windowLease?.cancel(reason);
    windowLease = undefined;
    prefetchedAt = undefined;
    for (const { handle, reasons } of leases.values()) {
      // The outgoing surface can dispose before the incoming owner mounts in
      // the same turn. Let that owner join an already dispatched neighbor.
      // No grace for queued work, scope changes or an explicit cache clear.
      if (reason === "disposed" && reasons.includes("adjacent") && handle.status().inFlight)
        setTimeout(() => handle.cancel(reason), 0);
      else handle.cancel(reason);
    }
    leases.clear();
  }
  function resetSignals() {
    for (const kind of gestures) delete intents[kind];
    visible = direction = undefined;
  }

  const gated = () => {
    if (!browser) return "ssr";
    if (!client.status().online || navigator.onLine === false) return "offline";
    if (policy?.budget?.pauseWhenHidden !== false && document.hidden) return "hidden";
    if (policy?.budget?.respectSaveData !== false && connection?.saveData) return "save-data";
    return undefined;
  };

  function reconcile() {
    if (disposed || !policy || !browser) return;
    clearTimeout(timer);
    const now = Date.now();
    const current = canonicalKey(list.params());
    if (current !== source) {
      source = current;
      listSince = now;
      active = undefined;
      resetSignals();
      cancelAll("scope-change");
    }
    blocked = gated();
    if (blocked) return cancelAll(blocked);

    const small = policy.detail?.smallList;
    const coverage = small ? list.coverage() : undefined;
    const completeListSize = coverage?.complete && !list.hasMore() ? list.count() : undefined;
    const smallList = small && completeListSize && completeListSize <= count(small.maxRows);
    const hasInterest = smallList || active !== undefined || visible?.ids.length || gestures.some(kind => intents[kind]);
    const sequence = hasInterest ? snapshot() : undefined;
    const ids = sequence?.ids ?? [];
    for (const type of gestures) {
      const signal = intents[type];
      if (signal && !sequence?.positions.has(signal.id)) delete intents[type];
    }
    const activeIndex = active === undefined ? -1 : sequence?.positions.get(active) ?? -1;
    // Hydrated rows may be visible before the server confirms their window.
    // Start the idle interval at confirmation so a quick detail click does
    // not queue a second list page alongside the foreground request.
    if (small || (policy.list?.window && !windowLease && list.windowLimit() !== undefined)) {
      if (!(coverage ?? list.coverage()).complete) {
        stopWaiting ??= client.subscribeEvents(event => {
          // A merged list's logical ID can differ from the physical frame ID.
          // Check once after application, even for zero-delta SSR confirmation.
          if (event.type !== "cut:frame" || confirmationQueued) return;
          confirmationQueued = true;
          queueMicrotask(checkConfirmation);
        });
      } else if (stopWaiting) {
        stopWaitingForList();
        listSince = Math.max(now, blockedUntil);
      }
    }
    const decision = evaluateWarmPolicy(policy, {
      order: ids, now, active, activeIndex, direction, visible, intents, blockedUntil,
      listSince: stopWaiting ? undefined : listSince, completeListSize,
    });
    if (decision.wakeAt !== undefined) timer = setTimeout(reconcile, decision.wakeAt - now);
    if (now < blockedUntil) {
      blocked = "cooldown";
      return;
    }
    // #4's scheduler bounds cache size and background bytes after receipt. Neither
    // a row cap nor a measured byte count proves a bound on a future comments frame.
    if (policy.detail?.bulk) blocked = "bulk-byte-ceiling-unsupported";
    watched.clear();
    const desired = new Map<string, Interest & { params: Query }>();
    for (const request of decision.requests) {
      if (!sequence?.positions.has(request.id)) continue;
      watched.add(request.id);
      const row = list.value(request.id);
      if (row === undefined) continue;
      const params = definition.params(row);
      if (client.hasForegroundCut(definition.detail, params)) continue;
      const key = canonicalKey(params);
      const prev = desired.get(key);
      if (!prev) desired.set(key, { params, priority: request.priority, reasons: [...request.reasons] });
      else for (const reason of request.reasons) include(prev, request.priority, reason);
    }
    let bytes = 0;
    let running = 0;
    // Adjacent keys can share one sweep batch. Charge its bytes once.
    const charged = new Set<string>();
    const account = (handle: PreloadHandle) => {
      const status = handle.status();
      if (status.bytes) {
        const key = handle.cutId?.() ?? handle.id;
        if (!charged.has(key)) bytes += status.bytes;
        charged.add(key);
      }
      if (!pending(status.state)) return false;
      running++;
      return true;
    };
    // Keep completed demands without rescheduling them on every unrelated row change.
    for (const [key, lease] of leases) {
      if (!desired.has(key)) {
        lease.handle.cancel("obsolete");
        leases.delete(key);
      } else account(lease.handle);
    }
    const budget = policy.budget?.maxBufferedBytes ?? Infinity;
    for (const [key, request] of desired) {
      const old = leases.get(key);
      if (old) {
        old.reasons = request.reasons;
        if (old.priority !== request.priority) {
          old.priority = request.priority;
          old.handle.setPriority(request.priority);
        }
        continue;
      }
      if (bytes >= budget) {
        blocked = "byte-budget";
        break;
      }
      if (running >= concurrency) {
        // Preempt speculation rather than making focus wait for a background page.
        const victim = request.priority === "user-visible" && [...leases].find(([, l]) =>
          l.priority === "background" && pending(l.handle.status().state));
        if (!victim) continue;
        victim[1].handle.cancel("higher-priority-intent");
        leases.delete(victim[0]);
        running--;
      }
      const handle = client.preload(definition.detail, request.params, {
        demandReason: request.reasons[0] ?? "intent",
        priority: request.priority, ttlMs, deadlineMs: handoffMs,
      });
      leases.set(key, { handle, priority: request.priority, reasons: request.reasons });
      // A live batch or parked hit has already settled. Fill the remaining
      // slots now without a separate reconciliation for each cache hit.
      if (!account(handle)) continue;
      void handle.done.then(() => {
        if (!disposed && leases.get(key)?.handle === handle) reconcile();
      });
    }
    if (bytes >= budget || !concurrency) return;
    const limit = list.windowLimit();
    if (limit !== undefined && decision.prefetchMore && prefetchedAt !== limit && list.hasMore()) {
      prefetchedAt = limit;
      list.prefetchMore(decision.prefetchMore, { priority: "user-visible" });
    }
    if (!windowLease && limit !== undefined && decision.window && running < concurrency) {
      const { maxRows, chunkSize } = decision.window;
      windowLease = list.warmWindow({ maxRows, chunkSize, priority: "background" });
    }
  }

  const cleanup: Array<() => void> = [];
  if (policy && browser) {
    const listen = (target: EventTarget | undefined, event: string) => {
      target?.addEventListener?.(event, reconcile);
      cleanup.push(() => target?.removeEventListener?.(event, reconcile));
    };
    listen(document, "visibilitychange");
    listen(connection, "change");
    listen(window, "online");
    listen(window, "offline");
    let online = client.status().online;
    cleanup.push(client.status.subscribe(status => {
      if (online === status.online) return;
      online = status.online;
      reconcile();
    }));
    // Only observe order. Reading job state inside a reactive effect would feed
    // scheduler changes back into scheduling, even with an unchanged list.
    let queued = false;
    const invalidate = () => {
      if (queued || disposed) return;
      queued = true;
      queueMicrotask(() => { queued = false; reconcile(); });
    };
    if (orderSource && orderSource !== list.rows) cleanup.push(orderSource.subscribe(() => {
      if (!cachedOrder || cachedOrder.version !== orderSource.orderVersion?.()) invalidate();
    }));
    cleanup.push(list.rows.subscribe(deltas => {
      // Content-only edits to unrelated keys do not change the candidate set.
      // A custom unversioned order remains conservative.
      if (cachedOrder && cachedOrder.version === orderSource?.orderVersion?.() &&
          source === canonicalKey(list.params()) && !deltas.some(d => {
            const key = d.path[0];
            return key === active || gestures.some(kind => key === intents[kind]?.id) || watched.has(key);
          })) return;
      invalidate();
    }));
    if (!orderSource && options.order) cleanup.push(observeReactive(() => { order(); invalidate(); }));
    reconcile();
  }

  function prepare(row: Row) {
    const transfer = handoff?.(row);
    // A real click bypasses dwell, speculative concurrency and cooldown. The new
    // lease is owned by the navigation, so list teardown cannot cancel it.
    const params = definition.params(row);
    const destination = policy && browser && !gated() && !client.hasForegroundCut(definition.detail, params)
      ? client.preload(definition.detail, params, { priority: "critical", demandReason: "intent", ttlMs: handoffMs, deadlineMs: handoffMs })
      : undefined;
    let released = false;
    return {
      eligible: transfer?.eligible ?? false,
      release() {
        if (released) return;
        released = true;
        destination?.cancel("abandoned");
        transfer?.release();
      },
    };
  }

  const queryFor = (value = options.query) => typeof value === "function" ? value() : value;
  const nav: ListDetailBinding<Row> = {
    intent(target, kind = "hover") {
      if (disposed || !policy) return;
      const id = keyFor(target);
      if (id === undefined || intents[kind]?.id === id) return;
      if (kind === "hover") for (const o of warmObservers.get(client) ?? []) {
        if (o.view === definition.detail.name) o.hover(id);
      }
      intents[kind] = { id, since: Date.now() };
      reconcile();
    },
    cancelIntent(id, kind) {
      for (const type of gestures) {
        if ((!kind || type === kind) && (id === undefined || id === intents[type]?.id)) delete intents[type];
      }
      reconcile();
    },
    visible(ids) {
      if (disposed || !policy) return;
      if (visible && visible.ids.length === ids.length && visible.ids.every((id, i) => id === ids[i])) return;
      // Keep existing demand for rows still on screen during a scroll.
      const retained = policy.detail?.viewport ? ids.filter(id => watched.has(id)) : undefined;
      visible = { ids: [...ids], since: Date.now(), retained };
      reconcile();
    },
    active(id) {
      if (disposed || active === id) return;
      active = id;
      reconcile();
    },
    direction(delta) { direction = { delta, since: Date.now() }; reconcile(); },
    prepare(target) {
      if (disposed || !browser) return false;
      const row = rowFor(target);
      return row !== undefined && prepare(row).eligible;
    },
    open(target, opts) {
      if (disposed || !router || !route || !browser) return false;
      const row = rowFor(target);
      if (row === undefined) return false;
      const transfer = prepare(row);
      try {
        router.navigate(route, definition.params(row), queryFor(opts?.query), {
          onAbandon: transfer.release,
          ...(transfer.eligible ? { transition: { holdMs: 0, waitFor: [] } } : {}),
        });
      } catch (error) {
        transfer.release();
        throw error;
      }
      return true;
    },
    step(delta) {
      if (disposed || active === undefined) return false;
      const { ids, positions } = snapshot();
      const index = positions.get(active) ?? -1;
      const next = ids[index + delta];
      if (index < 0 || next === undefined || !nav.open(next)) return false;
      active = next;
      nav.direction(delta);
      return true;
    },
    link(row, opts) {
      if (!router || !route) throw new Error("List detail links require a router and route");
      const read = typeof row === "function" ? row as () => Row : () => row;
      return {
        href: () => router.href(route, definition.params(read()), queryFor(opts?.query)),
        onPointerEnter: event => { if (event.pointerType !== "touch") nav.intent(read()); },
        onPointerLeave: () => nav.cancelIntent(keyFor(read()), "hover"),
        onFocus: () => nav.intent(read(), "focus"),
        onBlur: () => nav.cancelIntent(keyFor(read()), "focus"),
        onClick: event => {
          const anchor = event.currentTarget as HTMLAnchorElement | null;
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
              event.shiftKey || event.altKey || anchor?.hasAttribute("download") ||
              (anchor?.target && anchor.target !== "_self")) return;
          if (nav.open(read(), opts)) event.preventDefault();
        },
      };
    },
    inspect: () => ({
      blocked,
      leases: [...leases.values()].map(({ handle, priority, reasons }) => ({ jobId: handle.id, priority, reasons })),
    }),
    clear(opts) {
      if (disposed) return;
      cancelAll("clear");
      resetSignals();
      active = undefined;
      client.clearPreviews();
      blockedUntil = Date.now() + count(opts?.cooldownMs, 750);
      let times = cooldowns.get(client);
      if (!times) cooldowns.set(client, times = new WeakMap());
      times.set(definition.detail, blockedUntil);
      listSince = blockedUntil;
      reconcile();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAll("disposed");
      for (const stop of cleanup) stop();
      options.onDispose?.();
    },
  };
  return nav;
}
