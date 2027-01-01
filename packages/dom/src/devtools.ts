/**
 * Zero-dependency mountable DevTools overlay (`@doeixd/uivm/devtools`).
 *
 * Powered by `client.inspect()` and `client.subscribeEvents()` — tree-shaken
 * completely out of production bundles unless explicitly imported.
 */

import {
  createTraceRecorder,
  inspectDomNode,
  redactTraceValue,
  type DomAttributionChain,
  type RedactedTraceExport,
  type TraceRecorder,
} from "./trace-protocol.js";

export * from "./trace-protocol.js";

export interface DevtoolsClientEvent {
  readonly type: string;
  readonly cutId?: string;
  readonly view?: string;
  readonly params?: Record<string, readonly unknown[]>;
  readonly watermark?: bigint;
  readonly deltaCount?: number;
  readonly clientSeq?: number;
  readonly table?: string;
  readonly op?: string;
  readonly key?: string;
  readonly action?: string;
  readonly ok?: boolean;
  readonly conflict?: boolean;
  readonly errorTag?: string;
  readonly fromPreload?: boolean;
}

export interface DevtoolsPlanHalf {
  readonly where?: readonly unknown[];
  readonly rootWhere?: readonly unknown[];
  readonly joins: readonly unknown[];
  readonly includes: readonly unknown[];
  readonly orderBy?: readonly unknown[];
  readonly limit?: { readonly count: number; readonly overscan?: number };
}

export interface DevtoolsCutSnapshot {
  readonly cutId: string;
  readonly view: string;
  readonly params: Record<string, readonly unknown[]>;
  readonly watermark: bigint;
  readonly plan: {
    readonly root: string;
    readonly placement: string;
    readonly serverAggregate?: boolean;
    readonly params: readonly { readonly key: string; readonly table: string; readonly column: string }[];
    readonly server: DevtoolsPlanHalf;
    readonly client: DevtoolsPlanHalf;
  };
  readonly stats: {
    readonly active: boolean;
    readonly visible: number;
    readonly nestedStreams: number;
    readonly nestedEntries: number;
    readonly mirrorRows: number;
    readonly waiting?: number;
    readonly failed?: number;
  };
  readonly confirmedRows?: number;
  readonly targetRows?: number;
  readonly expanding?: boolean;
  readonly hasMore?: boolean;
  readonly freshness?: string;
  readonly role?: string;
  readonly demand?: { readonly owners: number; readonly visible: number; readonly priority: string };
  readonly error?: unknown;
  readonly waiting?: boolean;
  readonly loading?: boolean;
  readonly coverage?: {
    readonly confirmedRows?: number;
    readonly targetRows?: number;
    readonly expanding?: boolean;
    readonly hasMore?: boolean;
    readonly freshness?: string;
  };
  readonly sampleRows?: readonly unknown[];
}

export interface DevtoolsDerivedSnapshot {
  readonly id?: string;
  readonly name: string;
  readonly kind: "view" | "value";
  readonly sources: readonly string[];
  readonly visible?: number;
  readonly sample?: unknown;
}

export interface DevtoolsStatusSnapshot {
  readonly online: boolean;
  readonly queuedMutations: number;
  readonly pendingMutations: number;
  readonly activeCuts: number;
  readonly watermark: bigint;
}

export interface DevtoolsLocalTableDetail {
  readonly name: string;
  readonly sourceId?: string;
  readonly ownership?: string;
  readonly readiness?: string;
  readonly execution?: string;
  readonly rows: number;
  readonly persist: boolean | string;
  readonly broadcast: boolean;
  readonly singleton: boolean;
  readonly sampleRows?: readonly unknown[];
}

export interface DevtoolsSchedulerJobSnapshot {
  readonly id: string;
  readonly view: string;
  readonly priority?: string;
  readonly requestedPriority?: string;
  readonly effectivePriority: string;
  readonly state?: string;
  readonly reason?: string;
  readonly confirmedRows?: number;
  readonly loadedRows?: number;
  readonly targetRows?: number;
  readonly chunks?: number;
  readonly bytes?: number;
  readonly inFlight?: boolean;
  readonly hasMore?: boolean;
  readonly explanation?: string;
  readonly promotionReason?: string;
  readonly demandReason?: string;
  readonly paramsRedacted?: boolean;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly requestedLimit?: number;
  readonly confirmedLimit?: number;
  readonly cutId?: string;
  readonly status?: {
    readonly state: string;
    readonly reason?: string;
    readonly loadedRows: number;
    readonly targetRows?: number;
    readonly chunks: number;
    readonly bytes?: number;
    readonly inFlight: boolean;
    readonly hasMore?: boolean;
  };
}

export interface DevtoolsSchedulerSnapshot {
  readonly jobs: readonly DevtoolsSchedulerJobSnapshot[];
  readonly trace?: readonly {
    readonly event: string;
    readonly timestamp: number;
    readonly view: string;
    readonly jobId: string;
    readonly cutId?: string;
  }[];
  readonly activeHolds?: readonly string[];
  readonly activeHoldReasons?: readonly string[];
  readonly holdCount?: number;
  readonly inFlightCount?: number;
  readonly metrics?: {
    readonly prefetchedBytesUsed?: number;
    readonly unusedBytesEvicted?: number;
    readonly prefetchedBytesWasted?: number;
    readonly totalBytesMeasured?: number;
    readonly activeCuts?: number;
    readonly parkedCuts?: number;
    readonly promotions?: number;
    readonly evictions?: number;
  };
  readonly cache?: {
    readonly parkedViews?: number;
    readonly maxViews?: number;
    readonly estimatedBytes?: number;
    readonly maxBytes?: number;
  };
}

export interface DevtoolsNavigationRecord {
  readonly navigationId: number;
  readonly from?: string;
  readonly to?: string;
  readonly displayedRoute?: string;
  readonly requestedRoute?: string;
  readonly phase: string;
  readonly outcome?: string;
  readonly policySource?: string;
  readonly holdMs?: number;
  readonly holdRemainingMs?: number;
  readonly remainingMs?: number;
  readonly holdReason?: string;
  readonly timeToShellMs?: number;
  readonly timeToUsableMs?: number;
  readonly requiredKeys?: readonly string[];
  readonly deferredKeys?: readonly string[];
  readonly pendingRequired?: readonly string[];
  readonly pendingDeferred?: readonly string[];
  readonly indicatorVisible?: boolean;
  readonly indicatorShown?: boolean;
  readonly fallbackRevealed?: boolean;
  readonly skeletonVisible?: boolean;
  readonly warmHit?: boolean;
  readonly cacheAdopted?: boolean;
  readonly supersessionReason?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface DevtoolsOutletLike {
  readonly transition?: () => {
    readonly navigationId: number;
    readonly from?: string;
    readonly to?: string;
    readonly phase: string;
    readonly indicatorVisible: boolean;
    readonly pendingRequired: readonly string[];
    readonly pendingDeferred: readonly string[];
    readonly holdRemainingMs: number;
    readonly remainingMs?: number;
    readonly holdReason?: string;
    readonly policySource?: string;
    readonly supersessionReason?: string;
  };
  getTransitionHistory?(): readonly DevtoolsNavigationRecord[];
}

export interface DevtoolsPendingWrite {
  readonly clientSeq: number;
  readonly kind?: "mutation" | "action";
  readonly table?: string;
  readonly op?: string;
  readonly key?: string;
  readonly action?: string;
}

export interface DevtoolsInspectSnapshot {
  readonly lastWatermark: bigint;
  readonly status?: DevtoolsStatusSnapshot;
  readonly activeCuts: readonly DevtoolsCutSnapshot[];
  readonly derivedViews?: readonly DevtoolsDerivedSnapshot[];
  readonly pendingMutations: readonly DevtoolsPendingWrite[];
  readonly atomicOperations?: readonly {
    operationId: string; state: string; createdAt: number; expiresAt: number;
    retryable: boolean; affectedRows: number;
  }[];
  readonly pendingActions?: readonly DevtoolsPendingWrite[];
  readonly localTables: Readonly<Record<string, number>>;
  readonly localTableDetails?: readonly DevtoolsLocalTableDetail[];
  readonly preloadCount: number;
  readonly scheduler?: DevtoolsSchedulerSnapshot;
  readonly warming?: readonly {
    view: string; mode: string; reason: string; limit: number; proposed: number;
    hits: number; visits: number; hovers: number; conversions: number;
    payloadBytes: number; estimatedBytes?: number; reserved: number; remainingBytes?: number; bytesPerRow: number;
    buckets: Record<string, { samples: number; used: number }>;
  }[];
  /** Last observed metadata only. Inspecting must never read through a resolver. */
  readonly listDetails?: {
    readonly resolvers: readonly {
      readonly view: string;
      readonly coverage: {
        readonly state: string;
        readonly fields: readonly string[];
        readonly source?: string;
        readonly freshness?: string;
        readonly reason?: string;
      };
    }[];
    readonly bindings: readonly {
      readonly blocked?: string;
      readonly leases: readonly {
        readonly jobId: string;
        readonly priority: string;
        readonly reasons: readonly string[];
      }[];
    }[];
  };
  readonly navigationHistory?: readonly DevtoolsNavigationRecord[];
}

export interface DevtoolsClientLike {
  inspect(): DevtoolsInspectSnapshot;
  /** Resolve metadata only when the user expands a query. */
  coverage?(view: string, params: DevtoolsCutSnapshot["params"]): {
    readonly state: string;
    readonly source: string;
    readonly sourceView?: string;
    readonly cutId?: string;
    readonly fields: readonly string[];
    readonly missing: readonly string[];
    readonly freshness: string;
    readonly editable: boolean;
  };
  subscribeEvents?(listener: (event: DevtoolsClientEvent) => void): () => void;
  readonly status?: {
    get?(): DevtoolsStatusSnapshot;
    subscribe(listener: (status: DevtoolsStatusSnapshot) => void): () => void;
  };
}

export interface MountDevtoolsOptions {
  readonly target?: Element | string;
  readonly initiallyOpen?: boolean;
  readonly maxEvents?: number;
  readonly position?: "bottom-right" | "bottom-left";
  readonly theme?: "dark" | "light" | "system";
  readonly recorder?: TraceRecorder;
  readonly outlet?: DevtoolsOutletLike;
}

export interface DevtoolsHandle {
  readonly recorder: TraceRecorder;
  refresh(): void;
  setOpen(open: boolean): void;
  isOpen(): boolean;
  setTheme(theme: "dark" | "light"): void;
  getTheme(): "dark" | "light";
  inspectNode(node: Node | null): DomAttributionChain | undefined;
  exportTrace(): RedactedTraceExport;
  unmount(): void;
}

interface RecordedEvent {
  readonly id: number;
  readonly time: string;
  readonly event: DevtoolsClientEvent;
}

type Theme = "dark" | "light";
type TabKey = "cuts" | "scheduler" | "state" | "events";
type EventFilter = "all" | "writes" | "views" | "errors";
type Child = Node | string | number | false | null | undefined | readonly Child[];

const THEME_KEY = "uivm:devtools:theme";
const POS_KEY = "uivm:devtools:pos";
const TABS = [["cuts", "Queries"], ["scheduler", "Loading"], ["state", "State"], ["events", "Activity"]] as const;

const CSS =
  '[data-uivm-devtools],[data-uivm-devtools] *{box-sizing:border-box}' +
  '[data-uivm-devtools]{--b:#09090b;--s:#18181b;--h:#27272a;--d:#27272a;--e:#3f3f46;--t:#f4f4f5;--k:#fafafa;--m:#a1a1aa;--z:#71717a;--g:#34d399;--w:#fbbf24;--r:#f87171;--x:0 16px 40px rgba(0,0,0,.55)}' +
  '[data-uivm-devtools][data-theme="light"]{--b:#fff;--s:#fafafa;--h:#f4f4f5;--d:#e4e4e7;--e:#d4d4d8;--t:#18181b;--k:#09090b;--m:#52525b;--z:#71717a;--g:#059669;--w:#d97706;--r:#dc2626;--x:0 12px 32px rgba(9,9,11,.12)}' +
  '[data-uivm-devtools] button,[data-uivm-devtools] input{font:inherit}' +
  '.u-rt{position:fixed;z-index:999999;font:12px system-ui,-apple-system,sans-serif;color:var(--t);contain:layout style}' +
  '.u-m{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}' +
  '.u-pl,.u-gr,.u-tb,.u-sg{display:inline-flex;align-items:center}' +
  '.uvdt-hdr,.u-pb,.u-r,.u-br,.u-sc,.u-tp,.u-ts,.uvdt-ev-row,.u-cs,.u-sb{display:flex}' +
  '.uvdt-hdr,.u-pb,.u-r,.u-br,.u-sc,.u-tp{align-items:center;gap:8px}' +
  '.uvdt-hdr,.u-pb,.u-br,.u-sc,.u-tp{justify-content:space-between}' +
  '.u-pn,.uvdt-body,.uvdt-ch,.u-ch2,.u-kv{display:flex;flex-direction:column}' +
  '.u-pl,.u-pn{background:var(--b);border:1px solid var(--d);box-shadow:var(--x)}' +
  '.u-pl,.uvdt-hdr,.uvdt-ch,.u-de summary{user-select:none}' +
  '.u-pl,.uvdt-hdr{cursor:grab;touch-action:none}' +
  '.u-pl{gap:7px;color:var(--t);border-radius:8px;padding:6px 11px}.u-pl:hover{background:var(--s);border-color:var(--e)}' +
  '.drag{cursor:grabbing!important}.u-gr{color:var(--z);flex:none}.u-gr svg{display:block}' +
  '.u-dt,.u-cv,.u-sr,.u-et,.u-tb,.uvdt-body>*{flex:none}' +
  '.u-dt{width:7px;height:7px;border-radius:50%;background:var(--g)}.u-dt.w{background:var(--w)}.u-dt.o{background:var(--r)}' +
  '.u-bd{font-weight:600;color:var(--k)}' +
  '.u-mu,.u-sb,.u-sr,.u-bt,.u-sb2,.u-de summary{color:var(--m)}' +
  '.u-dm,.u-sl,.u-em,.u-tb,.u-cn,.u-sc,.u-cv{color:var(--z)}' +
  '.u-ok{color:var(--g)}.u-wn{color:var(--w)}.u-er{color:var(--r)}' +
  '.u-pn{width:460px;max-width:94vw;max-height:74vh;border-radius:10px}.u-pn.w{width:660px}' +
  '.u-pn,.uvdt-list,.u-nm{overflow:hidden}' +
  '.uvdt-hdr,.u-pb,.u-ts,.u-cd,.u-ev,.u-gr2{border-bottom:1px solid var(--d)}' +
  '.u-ch2,.u-ex,.u-sg2{border-top:1px solid var(--d)}' +
  '.uvdt-hdr,.u-pb{background:var(--s)}.uvdt-hdr{padding:9px 12px}.u-pb{padding:5px 12px}' +
  '.u-pb,.u-bt,.u-cn,.u-sb,.u-sr,.u-sv,.u-pr,.u-sb2,.uvdt-ev-row,.u-cs,.u-de summary,.u-nt,.u-sc{font-size:11px}' +
  '.u-r,.u-kv{min-width:0}.u-bt,.u-tb,.u-sb2{background:transparent;cursor:pointer}' +
  '.u-bt{border:1px solid transparent;border-radius:5px;padding:3px 7px}' +
  '.u-bt:hover,.u-bt.on,.u-sb2.on,.uvdt-ch:hover,.u-ev:hover{background:var(--h)}' +
  '.u-bt:hover,.u-bt.on,.u-sb2.on,.u-tb.on{color:var(--k)}' +
  '.u-bt.on{border-color:var(--e)}.u-bt.rec{color:var(--r);border-color:var(--r)}' +
  '[data-uivm-devtools] :focus-visible{outline:2px solid var(--g);outline-offset:-2px;border-radius:4px}' +
  '.u-iw{order:-1}' +
  '.u-in,.u-st,.uvdt-list,.u-sg,.u-fi{border:1px solid var(--d);background:var(--s);border-radius:8px}' +
  '.u-in,.u-st{padding:8px 10px;margin-bottom:10px}.u-in{border-color:var(--e)}' +
  '.u-ch2{gap:4px;margin-top:6px;padding-top:6px}' +
  '.u-cs,.u-sb,.uvdt-ev-row,.u-sv,.u-pr{overflow-wrap:anywhere}' +
  '.u-cs,.u-sb,.uvdt-ev-row{flex-wrap:wrap;gap:4px 8px}' +
  '.u-hl{position:fixed;pointer-events:none;z-index:999998;border:2px solid #10b981;background:rgba(16,185,129,.12);border-radius:3px}' +
  '.u-ts{gap:14px;padding:0 12px}' +
  '.u-tb{border:none;border-bottom:2px solid transparent;padding:8px 2px;margin-bottom:-1px;gap:5px}' +
  '.u-tb:hover,.u-nm,.u-sv,.u-pr,.u-fi,.u-de[open] summary{color:var(--t)}.u-tb.on{border-bottom-color:var(--k)}.u-cn{font-weight:400}' +
  '.u-tb,.u-sc,.u-nm,.u-sb2.on,.u-et{font-weight:500}' +
  '.uvdt-body{padding:10px 12px;overflow-y:auto;flex:1;line-height:1.45}' +
  '.u-br{margin-bottom:8px}.u-fi{flex:1;padding:5px 9px;outline:none}.u-fi:focus{border-color:var(--e)}' +
  '.u-fi,.u-pr,.u-sg{border-radius:6px}.u-fi{min-width:0}.u-record{width:100%;margin-bottom:6px}' +
  '.u-fields{max-height:240px;overflow:auto;margin:6px 0}.u-field{display:grid;grid-template-columns:32% 1fr;gap:8px;overflow-wrap:anywhere;padding:5px 4px;border-bottom:1px solid var(--d);white-space:pre-wrap}.u-field:hover{background:var(--h)}' +
  '.u-sc{margin:12px 0 6px}.u-sc:first-child{margin-top:0}' +
  '.u-cd:last-child,.u-ev:last-child{border-bottom:none}' +
  '.uvdt-ch,.u-ev,.u-de summary{cursor:pointer}.uvdt-ch{gap:3px;padding:8px 10px}' +
  '.u-nm,.u-sr,.u-tb{white-space:nowrap}.u-nm{text-overflow:ellipsis}' +
  '.u-cv,.u-sl{font-size:10px}.u-cv{width:10px}.u-sb{padding-left:17px}' +
  '.u-ex{padding:8px 10px 10px;background:var(--b)}' +
  '.u-gr2,.u-sg2{display:grid;gap:6px 10px}.u-gr2{grid-template-columns:repeat(2,minmax(0,1fr));margin-bottom:8px;padding-bottom:8px}' +
  '.u-kv{gap:1px}.u-de[open] summary{margin-bottom:4px}' +
  '.u-pr{margin:4px 0 0;padding:8px;background:var(--s);border:1px solid var(--d);max-height:210px;overflow:auto;white-space:pre-wrap}' +
  '.u-sg2{grid-template-columns:repeat(4,minmax(0,1fr));margin-top:8px;padding-top:8px}' +
  '.u-sg{gap:2px;padding:2px}.u-sb2{border:none;border-radius:4px;padding:2px 8px}' +
  '.u-ev{padding:6px 8px}.uvdt-ev-row{align-items:baseline}.u-em{text-align:center;padding:20px 8px}.u-nt{margin:4px 0 8px}' +
  '@media(max-width:640px){' +
  '.u-rt[data-open="true"]{inset:auto 0 0!important;width:100vw}' +
  '.u-rt[data-open="true"] .u-pn{width:100%!important;max-width:none!important;height:74dvh;max-height:calc(100dvh - 48px);border-radius:14px 14px 0 0;border:none;border-top:1px solid var(--d)}' +
  '.u-pl{max-width:calc(100vw - 20px)}.uvdt-hdr{cursor:default;padding:8px 10px}.uvdt-hdr .u-dm,[data-uivm-devtools-wide]{display:none}' +
  '.u-bt,.u-sb2{min-height:34px;padding:5px 9px}.u-ts{overflow-x:auto;padding:0 10px}.u-tb,.u-fi{min-height:36px}' +
  '.uvdt-ch{padding:10px}.u-nm,.u-sr{white-space:normal;overflow-wrap:anywhere;flex:auto}.uvdt-hdr,.uvdt-hdr .u-r,.u-pb,.u-br{flex-wrap:wrap}.uvdt-body{padding:8px 10px;overscroll-behavior:contain}' +
  '[data-uivm-devtools] input{font-size:16px}.u-sg2{grid-template-columns:repeat(2,minmax(0,1fr))}}';

function append(p: Node, ch: Child): void {
  if (ch === false || ch == null) return;
  if (Array.isArray(ch)) return void ch.forEach((c) => append(p, c));
  p.appendChild(typeof ch === "string" || typeof ch === "number" ? document.createTextNode(String(ch)) : (ch as Node));
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Record<string, unknown>, ch?: Child): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on")) n.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
      else n.setAttribute(k, v === true ? "" : String(v));
    }
  }
  if (ch !== undefined) append(n, ch);
  return n;
}

const div = (c?: string, ch?: Child, p?: Record<string, unknown>) => el("div", c ? { class: c, ...p } : p, ch);
const sp = (c?: string, ch?: Child) => el("span", c ? { class: c } : undefined, ch);
const mkBtn = (label: Child, onClick: (e: Event) => void, p?: Record<string, unknown>) =>
  el("button", { type: "button", class: "u-bt", onClick, ...p }, label);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cap = (s?: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : "");
const unref = (t: unknown) => (t as { unref?: () => void } | undefined)?.unref?.();
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const show = (e: HTMLElement, on: boolean) => (e.style.display = on ? "" : "none");
const aria = (e: HTMLElement, k: string, on: boolean) => e.setAttribute(k, on ? "true" : "false");
const join = (...a: readonly unknown[]) => a.filter(Boolean).join(" · ");
const sec = (a: string, b?: string) => div("u-sc", b ? [sp("", a), sp("", b)] : sp("", a));
const statCell = (l: string, v: string) => div("u-kv", [div("u-sl", l), div("u-sv u-m", v)]);
type KvItem = readonly [string, string] | false | "" | null | undefined;
const kv = (l: string, v?: string | readonly string[]): KvItem =>
  typeof v === "string" ? (v ? [l, v] : false) : v?.length ? [l, v.join(", ")] : false;
const kvGrid = (pairs: readonly KvItem[]) => {
  const cs = pairs.filter((x): x is readonly [string, string] => Boolean(x)).map(([l, v]) => statCell(l, v));
  return cs.length > 0 && div("u-gr2", cs);
};
const listen = (t: EventTarget, evs: readonly [string, EventListener][], capture?: boolean) => {
  for (const [k, fn] of evs) t.addEventListener(k, fn, capture);
  return () => { for (const [k, fn] of evs) t.removeEventListener(k, fn, capture); };
};
const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const expProps = (key: string, isExp: boolean, onToggle: () => void, extra?: Record<string, unknown>) => ({
  role: "button", tabindex: "0", "aria-expanded": isExp ? "true" : "false", "data-uivm-focus": key,
  onClick: onToggle,
  onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") (e.preventDefault(), onToggle()); },
  ...extra,
});

const stor = (k: string, v?: string): string | null => {
  try {
    if (v !== undefined) return (localStorage.setItem(k, v), null);
    return localStorage.getItem(k);
  } catch { return null; }
};

const safeJson = (v: unknown, space = 2): string => JSON.stringify(redactTraceValue(v), null, space) ?? "";

function compactVal(v: unknown, max = 40): string {
  const s = redactTraceValue(v);
  if (typeof s === "string") return JSON.stringify(s.length > max ? `${s.slice(0, max - 1)}…` : s);
  if (s == null || typeof s !== "object") return String(s);
  const r = JSON.stringify(s) ?? String(s);
  return r.length > max ? `${r.slice(0, max - 1)}…` : r;
}

function formatParams(params: Record<string, readonly unknown[]>): Array<[string, string]> {
  const s = redactTraceValue(params);
  return isRec(s)
    ? Object.entries(s).map(([k, vals]) => {
        const a = Array.isArray(vals) ? vals : [vals];
        return [k.slice(k.lastIndexOf(".") + 1), compactVal(a.length === 1 ? a[0] : a, 24)];
      })
    : [];
}

async function copyText(btn: HTMLButtonElement, text: string, idle: string): Promise<void> {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {}
  if (!btn.isConnected) return;
  btn.textContent = ok ? "Copied" : "Copy failed";
  unref(setTimeout(() => { if (btn.isConnected) btn.textContent = idle; }, 1500));
}

const ST_LBL: Record<string, string> = {
  suspended: "Paused", parked: "Cached for reuse", running: "Loading", dispatching: "Loading", completed: "Ready",
  holding: "Waiting", fallback: "Showing fallback", committed: "Ready", superseded: "Replaced", error: "Failed",
};
const stLbl = (s?: string, fb = "") => (s && ST_LBL[s]) || cap(s) || fb;
const placeLbl = (p: string) => (p === "local" ? "Local" : p === "split" ? "Server + browser" : "Server");
const prioLbl = (p?: string) => (p === "user-visible" ? "User-visible" : cap(p));
const pauseLabels: Record<string, string> = {
  hidden: "Tab hidden", offline: "Offline", manual: "Manually paused",
  foreground: "Foreground work", budget: "Resource limit or data saver",
  backpressure: "Waiting for capacity",
};
const fmtBytes = (n = 0) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`);
const fmtMs = (ms: number) => `${Math.round(ms)} ms`;
const fmtList = (a: readonly string[]) => (a.length <= 2 ? a.join(", ") : `${a.slice(0, 2).join(", ")} +${a.length - 2}`);
const tone = (s: string) =>
  /^(act|run|pro|com)/i.test(s) ? "u-ok" : /^(sus|par|hol|fal|war|sta)/i.test(s) ? "u-wn" : /^(fai|can|sup|err)/i.test(s) ? "u-er" : "u-mu";

function redactParamLabel(params?: Readonly<Record<string, unknown>>, redacted?: boolean): string {
  if (redacted) return "params [redacted]";
  if (!params) return "";
  const s = redactTraceValue(params);
  const ks = isRec(s) ? Object.keys(s) : [];
  return ks.length ? `params(${ks.join(",")}) [redacted]` : "params [redacted]";
}

function getPendingWrites(snap: DevtoolsInspectSnapshot): DevtoolsPendingWrite[] {
  const out: DevtoolsPendingWrite[] = [], seen = new Set<string>();
  const add = (w: DevtoolsPendingWrite, fb: "mutation" | "action") => {
    const kind = w.kind ?? (w.action && !w.table ? "action" : fb);
    const id = `${kind}:${w.clientSeq}`;
    if (!seen.has(id)) (seen.add(id), out.push({ ...w, kind }));
  };
  for (const m of snap.pendingMutations) add(m, "mutation");
  for (const a of snap.pendingActions ?? []) add(a, "action");
  return out;
}

function describeHalf(h: DevtoolsPlanHalf, agg?: boolean): string | null {
  const f = (h.where?.length ?? 0) + (h.rootWhere?.length ?? 0);
  const s = join(
    f > 0 && plural(f, "filter"),
    h.joins.length > 0 && plural(h.joins.length, "join"),
    h.includes.length > 0 && plural(h.includes.length, "include"),
    Boolean(h.orderBy?.length) && "sorted",
    agg && "grouped",
    h.limit && ((h.limit.overscan ?? 0) > 0
      ? `${plural(h.limit.count, "row")} · ${h.limit.overscan} buffered`
      : plural(h.limit.count, "row")),
  );
  return s || null;
}

function describeEvent(ev: DevtoolsClientEvent): [string, string] {
  const wm = `Sync v${String(ev.watermark ?? 0n)}`, tgt = ev.action ?? `${ev.table ?? ""}${ev.key ? `:${ev.key}` : ""}`, v = ev.view ?? ev.cutId ?? "";
  switch (ev.type) {
    case "cut:mount": return [ev.fromPreload ? "Query reused preload" : "Query started", v];
    case "cut:frame": return [`Received ${plural(ev.deltaCount ?? 0, "change")} · ${wm}`, v];
    case "cut:params": return ["Query filters updated", v];
    case "cut:dispose": return ["Query stopped", v];
    case "mutation:send":
    case "action:send": return [ev.type === "action:send" ? "Sent action" : "Sent update", `${ev.op ?? ""} ${tgt} (#${ev.clientSeq ?? "?"})`.trim()];
    case "mutation:ack":
    case "action:ack": return [ev.ok ? "Saved" : ev.conflict || ev.errorTag === "IvmConflictError" ? "Conflict" : ev.errorTag ? `Rejected (${ev.errorTag})` : "Rejected", `${tgt} · ${wm}`.trim()];
    case "session:reset": return ["Session changed", "Activity cleared"];
    default: return /^(?:preload|scheduler|transition):/.test(ev.type) ? [ev.type.replace(":", " · "), v] : [ev.type, safeJson(ev, 0)];
  }
}

const evTone = (ev: DevtoolsClientEvent) =>
  ev.type === "session:reset" || ev.type.endsWith(":send") ? "u-wn" : ev.type.endsWith(":ack") ? (ev.ok === false ? "u-er" : "u-ok") : "u-mu";

const matchEvFilter = (ev: DevtoolsClientEvent, f: EventFilter) =>
  f === "all" ? true : f === "writes" ? ev.type.startsWith("mutation:") || ev.type.startsWith("action:") : f === "views" ? ev.type.startsWith("cut:") : ev.type.endsWith(":ack") && ev.ok === false;

function tabFingerprint(s: DevtoolsInspectSnapshot, t: TabKey, navs?: readonly DevtoolsNavigationRecord[]): string {
  const data = t === "cuts" ? [s.activeCuts, s.derivedViews]
    : t === "scheduler" ? [s.activeCuts.map(c => c.view), s.scheduler, s.warming, s.listDetails, navs]
    : [getPendingWrites(s), s.atomicOperations, s.localTableDetails ?? s.localTables];
  // Compare all records, even when there are more than the trace export limit.
  return JSON.stringify(redactTraceValue([s.lastWatermark, s.status, s.preloadCount, data], {
    maxArrayLength: Number.MAX_SAFE_INTEGER, maxStringLength: Number.MAX_SAFE_INTEGER, maxDepth: 12,
  }));
}

const dotCls = (on: boolean, pend: number) => (!on ? "u-dt o" : pend > 0 ? "u-dt w" : "u-dt");

function dataBlock(title: string, data: unknown): HTMLElement {
  const json = safeJson(data, 2);
  const copy = mkBtn("Copy", (e) => { e.stopPropagation(); void copyText(copy, json, "Copy"); }, { "aria-label": `Copy ${title}` });
  return el("details", { class: "u-de" }, [el("summary", undefined, title), copy, el("pre", { class: "u-pr u-m" }, json)]);
}

function searchBox(label: string, update: () => void) {
  return el("input", { type: "search", class: "u-fi", "aria-label": label, placeholder: label, onInput: update });
}

interface SampleSelection { search: string; row?: string }

function sampleBrowser(title: string, data: unknown, selection: SampleSelection) {
  // Filter, label and copy only sanitized data. Never search the source objects.
  const safe = redactTraceValue(data);
  const label = (v: unknown) => typeof v === "string" || typeof v === "number" ? String(v) : "";
  const rows = (Array.isArray(safe) ? safe : [safe]).map((value, i) => {
    const fields: Record<string, unknown> = isRec(value) ? value : { value };
    const id = label(fields.id) || label(fields.key) || String(i + 1);
    return { id, fields, label: join(id, label(fields.title ?? fields.name)), text: JSON.stringify(fields).toLowerCase() };
  });
  const fields = div("u-fields u-m");
  const search = searchBox("Find a row by field or value", refresh);
  search.value = selection.search;
  const select = el("select", { class: "u-fi u-record", "aria-label": "Sample row", onChange: display });
  const copy = mkBtn("Copy row", () => {
    if (select.value) void copyText(copy, JSON.stringify(rows[Number(select.value)]!.fields, null, 2), "Copy row");
  });
  function display() {
    const row = select.value ? rows[Number(select.value)] : undefined;
    copy.disabled = !row;
    if (row) selection.row = row.id;
    fields.replaceChildren();
    if (!row) return append(fields, div("u-em", "No matching sample rows."));
    append(fields, Object.entries(row.fields).map(([k, v]) => div("u-field", [
      sp("u-mu", k), sp(typeof v === "string" ? "" : "u-ok", JSON.stringify(v, null, 2) ?? "undefined"),
    ])));
  }
  function refresh() {
    selection.search = search.value;
    const q = selection.search.trim().toLowerCase();
    select.replaceChildren();
    let selected = 0;
    rows.forEach((row, i) => {
      if (!row.text.includes(q)) return;
      if (selection.row === row.id) selected = select.length;
      select.append(el("option", { value: i }, row.label));
    });
    if (select.length) select.selectedIndex = selected;
    show(select, rows.length > 1 && select.length > 0);
    display();
  }
  refresh();
  return div("", [
    div("u-br", [sp("u-nm", title), copy]),
    (rows.length > 1 || !!selection.search) && div("u-br", search), select, fields, dataBlock("JSON · full sample", safe),
  ]);
}

export function mountDevtools(
  client: DevtoolsClientLike,
  options: MountDevtoolsOptions = {},
): DevtoolsHandle {
  const targetNode = typeof options.target === "string" ? document.querySelector(options.target) : (options.target ?? document.body);
  if (!targetNode) throw new Error("mountDevtools: target not found");

  const maxEvents = Math.max(10, options.maxEvents ?? 100);
  const pos = options.position ?? "bottom-right";
  const ownsRecorder = !options.recorder;
  const recorder = options.recorder ?? createTraceRecorder(client, { maxEvents: Math.max(maxEvents, 500) });

  const hasStatusGet = typeof client.status?.get === "function";
  let open = Boolean(options.initiallyOpen);
  const savedTheme = stor(THEME_KEY);
  const hasWin = typeof window !== "undefined";
  let theme: Theme =
    options.theme === "dark" || options.theme === "light" ? options.theme
      : savedTheme === "dark" || savedTheme === "light" ? savedTheme
        : options.theme === "system" && hasWin && window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  let wide = false, tab: TabKey = "cuts";
  let snapshot!: DevtoolsInspectSnapshot;
  if (open || !hasStatusGet) snapshot = client.inspect();
  let lastPaneFp = "", lastPillText = "", lastPillDot = "";
  let events: RecordedEvent[] = [];
  let eventSeq = 0, viewSearch = "", eventFilter: EventFilter = "all";
  const expanded = new Set<string>(), tabScroll = new Map<TabKey, number>();
  const selections = new Map<string, SampleSelection>();
  function sample(key: string, title: string, data: unknown) {
    if (!selections.has(key)) selections.set(key, { search: "" });
    return sampleBrowser(title, data, selections.get(key)!);
  }
  let pointer: number | undefined, deferredPaneSync = false, unmounted = false;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  let pickerActive = false;
  let inspectedChain: DomAttributionChain | null = null;
  let inspectedMissTarget: string | null = null;
  let highlightEl: HTMLDivElement | null = null;
  let pickerCleanup: (() => void) | undefined;

  let customPos: { x: number; y: number } | null = null;
  try {
    const p = JSON.parse(stor(POS_KEY) ?? "null") as { x?: unknown; y?: unknown } | null;
    if (p && typeof p.x === "number" && typeof p.y === "number" && Number.isFinite(p.x) && Number.isFinite(p.y)) customPos = { x: p.x, y: p.y };
  } catch {}
  let suppressNextPillClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | undefined;
  let activeDragCleanup: (() => void) | undefined;
  const clearSuppress = () => { if (suppressTimer) (clearTimeout(suppressTimer), (suppressTimer = undefined)); suppressNextPillClick = false; };

  const rootEl = el("div", { "data-uivm-devtools": "true", "data-theme": theme, "data-open": open ? "true" : "false", class: "u-rt" }, el("style", undefined, CSS));

  function applyPosition(): void {
    if (!customPos) return void Object.assign(rootEl.style, { top: "auto", bottom: "14px", left: pos === "bottom-left" ? "14px" : "auto", right: pos === "bottom-left" ? "auto" : "14px" });
    let { x, y } = customPos;
    if (hasWin && window.innerWidth > 0 && window.innerHeight > 0) {
      const r = rootEl.getBoundingClientRect();
      x = clamp(x, 8, Math.max(8, window.innerWidth - (r.width || (open ? (wide ? 660 : 460) : 200)) - 8));
      y = clamp(y, 8, Math.max(8, window.innerHeight - (r.height || (open ? 360 : 34)) - 8));
    }
    Object.assign(rootEl.style, { left: `${Math.round(x)}px`, top: `${Math.round(y)}px`, right: "auto", bottom: "auto" });
  }

  function attachDrag(handleEl: HTMLElement, isLauncher: boolean): void {
    handleEl.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (!isLauncher && ((e.target as HTMLElement | null)?.closest("button") || (hasWin && window.innerWidth <= 640))) return;
      if (isLauncher) clearSuppress();
      const pid = e.pointerId, r = rootEl.getBoundingClientRect();
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pid) return;
        const dx = ev.clientX - e.clientX, dy = ev.clientY - e.clientY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        if (!moved) { moved = true; handleEl.classList.add("drag"); try { handleEl.setPointerCapture?.(pid); } catch {} }
        customPos = { x: r.left + dx, y: r.top + dy };
        applyPosition();
      };

      let offDrag = () => {};
      const stop = (ev?: Event) => {
        if (ev && "pointerId" in ev && (ev as PointerEvent).pointerId !== pid) return;
        offDrag();
        activeDragCleanup = undefined;
        handleEl.classList.remove("drag");
        try { handleEl.releasePointerCapture?.(pid); } catch {}
        if (moved) {
          if (isLauncher) (clearSuppress(), (suppressNextPillClick = true), unref((suppressTimer = setTimeout(clearSuppress, 0))));
          if (customPos) stor(POS_KEY, JSON.stringify(customPos));
        }
      };

      activeDragCleanup?.();
      activeDragCleanup = () => stop();
      offDrag = listen(window, [["pointermove", onMove as EventListener], ["pointerup", stop], ["pointercancel", stop], ["blur", stop]]);
    });
  }

  const pillDot = sp("u-dt"), pillSummary = sp("u-mu");
  const grip = sp("u-gr");
  grip.setAttribute("aria-hidden", "true");
  grip.innerHTML = `<svg width="8" height="12" fill="currentColor">${[2, 6, 10].map((y) => `<circle cx="2" cy="${y}" r="1"/><circle cx="6" cy="${y}" r="1"/>`).join("")}</svg>`;
  const pillBtn = el("button", {
    type: "button", class: "u-pl", title: "Open DevTools", "aria-label": "Open DevTools", "data-uivm-devtools-toggle": "true",
    onClick: () => (suppressNextPillClick ? clearSuppress() : (setOpen(true), tabBtns[tab].focus({ preventScroll: true }))),
  }, [grip, pillDot, sp("u-bd", "UIVM"), sp("u-dm", "·"), pillSummary]);
  attachDrag(pillBtn, true);

  const hdrDot = sp("u-dt"), hdrWm = sp("u-dm u-m");
  const tabBtns = {} as Record<TabKey, HTMLButtonElement>, tabCnts = {} as Record<TabKey, HTMLSpanElement>;

  const tabsRow = el("div", { class: "u-ts", role: "group", "aria-label": "Sections" },
    TABS.map(([key, label]) => {
      const cnt = sp("u-cn u-m");
      const btn = el("button", {
        type: "button", "data-uivm-devtools-tab": key, class: "u-tb",
        onClick: () => {
          if (tab === key) return;
          tabScroll.set(tab, bodyEl.scrollTop);
          tab = key;
          lastPaneFp = "";
          const navs = getPassiveNavRecords();
          renderTabs(navs);
          renderActivePane(true, navs);
          bodyEl.scrollTop = tabScroll.get(tab) ?? 0;
        },
      }, [label, cnt]);
      return (tabBtns[key] = btn, tabCnts[key] = cnt, btn);
    }),
  );

  const searchInput = el("input", {
    class: "u-fi", type: "search", "aria-label": "Filter queries", "data-uivm-devtools-search": "true", placeholder: "Search queries, tables, IDs or parameters",
    onInput: () => { viewSearch = searchInput.value; show(clearSearchBtn, Boolean(viewSearch)); renderQueriesList(); },
  });
  const clearSearchBtn = mkBtn("Clear", () => { viewSearch = searchInput.value = ""; show(clearSearchBtn, false); renderQueriesList(); }, { style: "display:none" });
  const viewsSearchBar = div("u-br", [searchInput, clearSearchBtn]);
  const viewsListEl = div(), cutsPane = div("", [viewsSearchBar, viewsListEl]), schedulerPane = div(), statePane = div();

  const filterBtns = {} as Record<EventFilter, HTMLButtonElement>;
  const eventsBar = div("u-br", [
    div("u-sg", ([["all", "All"], ["writes", "Writes"], ["views", "Queries"], ["errors", "Errors"]] as const).map(([key, label]) =>
      (filterBtns[key] = mkBtn(label, () => {
        eventFilter = key;
        for (const k of Object.keys(filterBtns) as EventFilter[]) (filterBtns[k].className = k === key ? "u-sb2 on" : "u-sb2", aria(filterBtns[k], "aria-pressed", k === key));
        renderEventsList();
      }, { "data-uivm-devtools-filter": key, "aria-pressed": key === "all" ? "true" : "false", class: key === "all" ? "u-sb2 on" : "u-sb2" })),
    )),
    mkBtn("Clear log", () => { events = []; renderTabs(); renderEventsList(); }, { "data-uivm-devtools-clear": "true" }),
  ]);
  const eventsCapEl = div("u-dm u-sl", undefined, { style: "display:none;margin-bottom:5px" });
  const activitySearch = searchBox("Search activity by event, query or ID", renderEventsList);
  const eventsListEl = div(), eventsPane = div("", [div("u-br", activitySearch), eventsBar, eventsCapEl, eventsListEl]);
  const panes: Record<TabKey, HTMLElement> = { cuts: cutsPane, scheduler: schedulerPane, state: statePane, events: eventsPane };

  const inspectorCardEl = div("u-iw", undefined, { style: "display:none" });
  const bodyEl = div("uvdt-body", [cutsPane, schedulerPane, statePane, eventsPane, inspectorCardEl]);

  function queryLink(cutId?: string, view?: string, label = "Show query"): HTMLButtonElement | false {
    if (!cutId && !view) return false;
    return mkBtn(label, () => {
      const cut = snapshot.activeCuts.find(c => c.cutId === cutId);
      if (cut) expanded.add(`c:${cut.cutId}`);
      searchInput.value = cut?.cutId ?? view ?? cutId!;
      tabBtns.cuts.click();
      searchInput.dispatchEvent(new Event("input"));
      bodyEl.scrollTop = 0;
    });
  }

  const clrRel = () => releaseTimer && (clearTimeout(releaseTimer), (releaseTimer = undefined));
  const flushDeferred = () => {
    pointer = undefined;
    clrRel();
    if (deferredPaneSync) { deferredPaneSync = false; if (open) tab === "events" ? renderEventsList() : renderActivePane(false); }
  };
  const onBodyDown = (e: PointerEvent) => {
    if (e.button === 0 && pointer === undefined) (pointer = e.pointerId, clrRel());
  };
  const delayRelease = () => { clrRel(); unref(releaseTimer = setTimeout(flushDeferred, 120)); };
  const onBodyEnd = (e: Event) => {
    if (pointer === (e as PointerEvent).pointerId) (pointer = undefined, delayRelease());
  };
  const offBody = listen(bodyEl, [["pointerdown", onBodyDown as EventListener], ["click", flushDeferred],
    ["contextmenu", flushDeferred], ["scroll", () => { if (pointer === undefined) delayRelease(); }]]);

  const toggleExpanded = (key: string) => {
    expanded.has(key) ? expanded.delete(key) : expanded.add(key);
    lastPaneFp = "";
    renderActivePane(true);
    if (expanded.has(key)) {
      const head = [...bodyEl.querySelectorAll<HTMLElement>("[data-uivm-focus]")]
        .find(node => node.dataset.uivmFocus === key);
      if (head && head.parentElement!.getBoundingClientRect().bottom > bodyEl.getBoundingClientRect().bottom)
        bodyEl.scrollTop += head.getBoundingClientRect().top - bodyEl.getBoundingClientRect().top;
    } else selections.delete(key);
  };

  function card(
    key: string, title: Child, right: Child, rightCls: string, subs: readonly Child[],
    bodyFn: () => Child, attrs?: Record<string, unknown>, headAttrs?: Record<string, unknown>,
  ): HTMLElement {
    const isExp = expanded.has(key);
    return div("u-cd", [
      div("uvdt-ch", [
        div("u-tp", [div("u-r", [sp("u-cv", isExp ? "▾" : "▸"), title]), right !== undefined && right !== false && sp(`u-sr u-m ${rightCls}`.trim(), right)]),
        ...subs,
      ], expProps(key, isExp, () => toggleExpanded(key), headAttrs)),
      isExp && div("u-ex", bodyFn()),
    ], attrs);
  }

  function replacePane(container: HTMLElement, build: (frag: DocumentFragment) => void): void {
    const top = bodyEl.scrollTop;
    const act = document.activeElement;
    const opened = new Set<string>();
    let key: string | undefined, ordinal = 0, caret: number | null = null;
    const visit = (restore: boolean) => {
      for (const head of container.querySelectorAll<HTMLElement>("[data-uivm-focus]")) {
        const id = head.dataset.uivmFocus!;
        const detail = head.nextElementSibling?.querySelector("details");
        if (detail) {
          if (restore) detail.open = opened.has(id);
          else if (detail.open) opened.add(id);
        }
        if (restore && id === key) {
          const node = head.tagName === act?.tagName ? head :
            head.nextElementSibling?.querySelectorAll<HTMLElement>(act!.tagName)[ordinal];
          node?.focus({ preventScroll: true });
          if (caret != null && node instanceof HTMLInputElement) node.setSelectionRange(caret, caret);
        } else if (!restore && (head === act || head.nextElementSibling?.contains(act))) {
          key = id;
          if (act && head !== act) ordinal = [...head.nextElementSibling!.querySelectorAll(act.tagName)].indexOf(act);
          if (act instanceof HTMLInputElement) caret = act.selectionStart;
        }
      }
    };
    visit(false);
    const frag = document.createDocumentFragment();
    build(frag);
    container.replaceChildren(frag);
    visit(true);
    bodyEl.scrollTop = top;
    if (customPos) applyPosition();
  }

  function renderInspectorCard(): void {
    if (!open) return;
    if (!inspectedChain && !inspectedMissTarget) return (show(inspectorCardEl, false), inspectorCardEl.replaceChildren());
    show(inspectorCardEl, true);
    const closeBtn = mkBtn("✕", () => { inspectedChain = inspectedMissTarget = null; renderInspectorCard(); }, { "aria-label": "Dismiss" });
    const r = inspectedChain?.resolved;
    inspectorCardEl.replaceChildren(div("u-in", [
      div("u-tp", [sp("u-nm u-m", `Inspected: ${inspectedChain ? inspectedChain.target : (inspectedMissTarget ?? "node")}`), closeBtn]),
      ...(inspectedChain && r
        ? [
            kvGrid([
              kv("Binding", r.binding),
              kv("Component", join(r.component, r.surface)),
              kv("Query", r.view && (r.parentViews?.length ? `${r.view} ← ${r.parentViews.join(" ← ")}` : r.view)),
              kv("Fragment", join(r.fragment, r.relation)),
              kv("Runs on", join(r.placement && placeLbl(r.placement), r.cutId)),
              kv("Record", [r.table, r.key].filter(Boolean).join(":")),
              kv("Source", r.source && [r.source.file, r.source.line, r.source.column].filter((x) => x != null).join(":")),
            ]),
            queryLink(r.cutId, r.view),
            div("u-ch2", inspectedChain.chain.map((entry, idx) => {
              const m = entry.meta as Record<string, unknown>;
              const ps = join(m.label, ...(["binding", "component", "surface", "view", "fragment", "relation", "cutId"] as const).map((k) => m[k] && `${k === "relation" ? "rel" : k === "cutId" ? "cut" : k}=${m[k]}`));
              return div("u-cs u-m", [sp("u-dm", idx ? "↑" : "Node"), sp("u-ok", entry.tagName), ps && sp("u-mu", ps)]);
            })),
          ]
        : [div("u-dm u-nt", "No attribution on this node.")]),
    ], { "data-uivm-dt-inspector": inspectedChain ? "true" : "empty" }));
    if (customPos) applyPosition();
  }

  const removeHl = () => { highlightEl?.remove(); highlightEl = null; };
  const pickerBtn = mkBtn("Inspect", () => setPickerActive(!pickerActive), { "data-uivm-dt-picker": "true", "aria-label": "Inspect", "aria-pressed": "false" });

  function setPickerActive(next: boolean): void {
    if (pickerActive === next) return;
    pickerActive = next;
    pickerBtn.className = next ? "u-bt on" : "u-bt";
    aria(pickerBtn, "aria-pressed", next);
    pickerBtn.textContent = next ? "Inspecting…" : "Inspect";
    pickerCleanup?.();
    pickerCleanup = undefined;
    removeHl();
    if (!next) return;

    const resolveT = (e: Event): EventTarget | null => (typeof e.composedPath === "function" ? e.composedPath()[0] : undefined) ?? e.target;
    const isIn = (n: EventTarget | null) => n instanceof Node && (rootEl.contains(n) || n === highlightEl);
    const onHover = (e: Event) => {
      const t = resolveT(e);
      if (isIn(t)) return removeHl();
      const h = t instanceof Element ? t : t instanceof Node ? t.parentElement : null;
      if (!h) return;
      if (!highlightEl) document.body.appendChild((highlightEl = el("div", { class: "u-hl", "data-uivm-dt-highlight": "true" })));
      const r = h.getBoundingClientRect();
      Object.assign(highlightEl.style, { left: `${Math.round(r.left)}px`, top: `${Math.round(r.top)}px`, width: `${Math.max(0, Math.round(r.width))}px`, height: `${Math.max(0, Math.round(r.height))}px` });
    };
    const onClick = (e: MouseEvent) => {
      const t = resolveT(e);
      if (isIn(t)) return;
      e.preventDefault();
      e.stopPropagation();
      const node = t instanceof Node ? t : null, chain = inspectDomNode(node);
      inspectedChain = chain ?? null;
      inspectedMissTarget = chain ? null : node instanceof Element ? node.tagName.toLowerCase() : (node?.nodeName ?? "node");
      setPickerActive(false);
      renderInspectorCard();
      bodyEl.scrollTop = 0;
    };
    const off = listen(document, [["mouseover", onHover], ["pointermove", onHover], ["click", onClick as EventListener]], true);
    pickerCleanup = () => (off(), removeHl());
  }

  const profileSummaryEl = el("span", { class: "u-dm u-m", "data-uivm-dt-summary": "true" });
  const profileBtn = mkBtn("Record", () => { recorder.isProfiling() ? recorder.stopProfiling() : recorder.startProfiling(); renderProfilerBar(); }, { "data-uivm-dt-profile": "true", "aria-pressed": "false" });
  const exportBtn = mkBtn("Copy trace", () => void copyText(exportBtn, JSON.stringify(recorder.exportRedactedTrace(), null, 2), "Copy trace"), { "data-uivm-dt-export": "true" });
  const profilerBarEl = div("u-pb", [div("u-r", [profileBtn, exportBtn]), profileSummaryEl]);

  function renderProfilerBar(): void {
    if (!open) return;
    const sum = recorder.getProfileSummary();
    profileBtn.textContent = sum.active ? "Stop" : "Record";
    profileBtn.className = sum.active ? "u-bt rec" : "u-bt";
    aria(profileBtn, "aria-pressed", sum.active);
    profileSummaryEl.textContent = `${plural(sum.totalEvents, "event")} · ${plural(sum.deltas, "update")} · ${sum.rejects} rejected`;
  }

  const themeBtn = mkBtn("", () => setTheme(theme === "dark" ? "light" : "dark"), { "data-uivm-devtools-theme": "true", "aria-label": "Theme" });
  const syncTheme = () => (themeBtn.textContent = theme === "dark" ? "Light" : "Dark");
  syncTheme();

  const wideBtn = mkBtn("⤢", () => { wide = !wide; panelEl.className = wide ? "u-pn w" : "u-pn"; wideBtn.textContent = wide ? "⤡" : "⤢"; applyPosition(); }, { "data-uivm-devtools-wide": "true", "aria-label": "Resize" });

  const hdrEl = div("uvdt-hdr", [
    div("u-r", [hdrDot, sp("u-bd", "UIVM"), hdrWm]),
    div("u-r", [pickerBtn, themeBtn, mkBtn("Refresh", () => syncSnapshot(true), { "data-uivm-devtools-refresh": "true" }), wideBtn, mkBtn("✕", () => setOpen(false), { "data-uivm-devtools-close": "true", "aria-label": "Close" })]),
  ]);
  attachDrag(hdrEl, false);

  const panelEl = div("u-pn", [hdrEl, tabsRow, profilerBarEl, bodyEl], { "data-uivm-devtools-panel": "true", role: "dialog", "aria-label": "UIVM DevTools" });

  function setTheme(next: Theme): void {
    if (theme === next) return;
    theme = next;
    rootEl.setAttribute("data-theme", theme);
    syncTheme();
    stor(THEME_KEY, theme);
  }

  function getPassiveNavRecords(): readonly DevtoolsNavigationRecord[] {
    const byId = new Map<number, DevtoolsNavigationRecord>();
    for (const src of [snapshot.navigationHistory, options.outlet?.getTransitionHistory?.()]) if (src) for (const r of src) byId.set(r.navigationId, r);
    const l = options.outlet?.transition?.();
    if (l && l.navigationId > 0) {
      const p = byId.get(l.navigationId), rem = l.holdRemainingMs ?? l.remainingMs, act = l.phase === "holding" || l.phase === "fallback";
      byId.set(l.navigationId, {
        ...p, ...l,
        ...(rem !== undefined ? { holdRemainingMs: rem } : {}),
        from: l.from ?? p?.from, to: l.to ?? p?.to,
        displayedRoute: l.phase === "holding" ? (l.from ?? p?.displayedRoute ?? p?.from) : (l.to ?? p?.displayedRoute ?? p?.to),
        requestedRoute: l.to ?? p?.requestedRoute ?? p?.to,
        outcome: act ? undefined : (p?.outcome ?? l.phase),
      });
    }
    return [...byId.values()];
  }

  function pruneExpanded(navs?: readonly DevtoolsNavigationRecord[]): void {
    if (!expanded.size && !selections.size) return;
    const ok = new Set<string>();
    const add = <T>(a: readonly T[] | undefined, p: string, f: (x: T) => unknown) => a?.forEach((x) => ok.add(`${p}:${f(x)}`));
    add(snapshot.activeCuts, "c", (c) => c.cutId);
    add(snapshot.derivedViews, "d", (d) => d.id ?? d.name);
    add(snapshot.scheduler?.jobs, "j", (j) => j.id);
    add(navs, "n", (n) => n.navigationId);
    add(getPendingWrites(snapshot), "m", (w) => `${w.kind}:${w.clientSeq}`);
    if (snapshot.localTableDetails) add(snapshot.localTableDetails, "l", (t) => t.name);
    else add(Object.keys(snapshot.localTables), "l", (k) => k);
    add(events, "e", (e) => e.id);
    for (const k of expanded) if (!ok.has(k)) expanded.delete(k);
    for (const k of selections.keys()) if (!expanded.has(k)) selections.delete(k);
  }

  const pendCount = () => Math.max(getPendingWrites(snapshot).length, snapshot.status?.pendingMutations ?? 0);

  function renderPill(): void {
    const st = !open && hasStatusGet ? client.status!.get!() : undefined;
    const online = st ? st.online : (snapshot.status?.online ?? true);
    const pending = st ? st.pendingMutations : pendCount();
    const queued = st ? st.queuedMutations : (snapshot.status?.queuedMutations ?? 0);
    const cuts = st ? st.activeCuts : snapshot.activeCuts.length;
    const d = dotCls(online, Math.max(pending, queued));
    if (d !== lastPillDot) pillDot.className = lastPillDot = d;
    const txt = !online ? (queued > 0 ? `Offline · ${queued} queued` : "Offline") : pending > 0 ? `${plural(pending, "write")} pending` : plural(cuts, "query", "queries");
    if (txt !== lastPillText) pillSummary.textContent = lastPillText = txt;
  }

  function renderHeader(): void {
    hdrDot.className = dotCls(snapshot.status?.online ?? true, Math.max(pendCount(), snapshot.status?.queuedMutations ?? 0));
    hdrWm.textContent = `Sync v${snapshot.lastWatermark}`;
  }

  function renderTabs(navs = getPassiveNavRecords()): void {
    const s = snapshot;
    const loading = (s.scheduler?.jobs ?? []).filter((j) => !/^(com|can|fai|evi|par)/i.test((j.status ?? j).state ?? "queued")).length + navs.filter((n) => n.phase === "holding" || n.phase === "fallback").length;
    const out = Math.max(pendCount(), s.status?.queuedMutations ?? 0);
    tabCnts.cuts.textContent = String(s.activeCuts.length);
    tabCnts.scheduler.textContent = loading ? String(loading) : "";
    tabCnts.state.textContent = out ? String(out) : "";
    tabCnts.events.textContent = String(events.length);
    for (const [k] of TABS) {
      const on = k === tab;
      tabBtns[k].className = on ? "u-tb on" : "u-tb";
      aria(tabBtns[k], "aria-pressed", on);
      show(panes[k], on);
    }
  }

  function renderQueriesList(): void {
    replacePane(viewsListEl, (frag) => {
      const s = snapshot, derived = s.derivedViews ?? [];
      show(viewsSearchBar, s.activeCuts.length + derived.length > 0 || Boolean(viewSearch));
      const q = viewSearch.trim().toLowerCase(), hit = (ps: readonly string[]) => !q || ps.some((p) => p.toLowerCase().includes(q));
      const exact = s.activeCuts.find(c => c.cutId === viewSearch);
      const cuts = exact ? [exact] : s.activeCuts.filter((c) => hit([c.view, c.plan.root, c.cutId, c.role ?? ""]) || hit([safeJson(c.params, 0)]));
      const fDer = exact ? [] : derived.filter((d) => hit([d.name, ...d.sources]));

      if (!s.activeCuts.length && !derived.length) return append(frag, div("u-em", "No active queries."));
      if (!cuts.length && !fDer.length) return append(frag, div("u-em", `No queries match "${viewSearch}".`));

      if (cuts.length) {
        append(frag, [sec(`Queries (${cuts.length})`), div("uvdt-list", cuts.map((c) => {
          const cov = c.coverage ?? {}, conf = c.confirmedRows ?? cov.confirmedRows, tgt = c.targetRows ?? cov.targetRows;
          const exp = c.expanding ?? cov.expanding ?? false, more = c.hasMore ?? cov.hasMore, fresh = c.freshness ?? cov.freshness;
          const isErr = Boolean(c.error) || (c.stats.failed ?? 0) > 0;
          const isWait = !isErr && Boolean(c.waiting || c.loading || (c.stats.waiting ?? 0) > 0 || (!c.stats.visible && (!c.stats.active || (fresh === "warming" && !exp))));
          const stLbl = isErr ? "Failed" : isWait ? "Loading…" : join(fresh === "stale" ? "Stale" : fresh === "warming" ? "Validating" : "Live", plural(c.stats.visible, "row"), c.stats.nestedStreams > 0 && `${c.stats.nestedStreams} nested`);
          const page = join(c.role && c.role !== "foreground" && cap(c.role), tgt !== undefined && `${conf ?? c.stats.visible} of ${tgt} requested`, exp ? "Loading more…" : more === true ? "More available" : more === false ? "End reached" : false);

          return card(
            `c:${c.cutId}`, sp("u-nm", c.view), stLbl, isErr ? "u-er" : isWait || fresh === "stale" || fresh === "warming" ? "u-wn" : "u-ok",
            [
              div("u-sb", [sp("u-dm", `Source · ${c.plan.root}`), sp("u-dm", placeLbl(c.plan.placement)), ...formatParams(c.params).map(([pk, pv]) => sp("u-m", [sp("u-dm", `${pk}: `), pv]))]),
              page && div("u-sb u-m", page),
            ],
            () => {
              const cli = describeHalf(c.plan.client), samples = c.sampleRows;
              const info = client.coverage?.(c.view, c.params);
              return [
                mkBtn("Show activity", () => {
                  activitySearch.value = JSON.stringify(c.cutId);
                  tabBtns.events.click();
                  filterBtns.all.click();
                  bodyEl.scrollTop = 0;
                }),
                info && [
                  sec("Data coverage", cap(info.state)),
                  kvGrid([
                    ["Source", join(cap(info.source), info.sourceView)],
                    ["Readiness", join(cap(info.freshness), info.editable ? "Editable" : "Read only")],
                    kv("Available", info.fields), kv("Missing", info.missing),
                  ]),
                  info.cutId && info.cutId !== c.cutId && queryLink(info.cutId, info.sourceView, "Inspect source"),
                ],
                isErr ? div("u-er", typeof c.error === "string" ? `Query failed: ${redactTraceValue(c.error)}` : "Query failed.")
                  : samples?.length ? sample(`c:${c.cutId}`, c.stats.visible > samples.length ? `Sample rows · ${samples.length} of ${c.stats.visible}` : `Sample rows · ${samples.length}`, samples)
                    : div("u-dm", isWait ? "Waiting for data…" : c.stats.visible > 0 ? "Row preview unavailable." : "No matching rows."),
                sec("Execution"),
                kvGrid([
                  ["Runs on", placeLbl(c.plan.placement)],
                  ["Cut ID", c.cutId],
                  ["Sync", `Sync v${c.watermark}`],
                  c.plan.placement !== "local" && ["Server", describeHalf(c.plan.server, c.plan.serverAggregate) ?? "All rows"],
                  (c.plan.placement !== "server" || Boolean(cli)) && ["Browser", cli ?? "All rows"],
                  c.role && ["Role", c.role],
                  c.demand && ["Demand", `${c.demand.priority} · ${c.demand.priority === "critical"
                    ? "pending destination" : c.demand.visible ? "visible owner" : "all offscreen"} · ${c.demand.visible}/${c.demand.owners} visible`],
                  (c.stats.mirrorRows > 0 || c.stats.nestedEntries > 0) && ["Cached", `${c.stats.mirrorRows} mirror · ${c.stats.nestedEntries} nested`],
                ]),
              ];
            },
            { "data-uivm-cut": c.cutId },
          );
        }))]);
      }

      if (fDer.length) {
        append(frag, [sec(`Computed locally (${fDer.length})`, "Uses existing data"), div("uvdt-list", fDer.map((d) => {
          const valSample = d.kind === "value" ? d.sample : undefined;
          return card(
            `d:${d.id ?? d.name}`, sp("u-nm", d.name),
            join(d.kind === "value" ? "Computed value" : "Computed list", d.visible !== undefined && plural(d.visible, "row")),
            "",
            [div("u-sb", [sp("u-dm", `Uses ${d.sources.join(", ") || "local data"}`), valSample !== undefined && sp("u-m", compactVal(valSample, 48))])],
            () => (d.sample !== undefined ? sample(`d:${d.id ?? d.name}`, d.kind === "value" ? "Current value" : "Sample rows", d.sample) : div("u-dm", "Row preview unavailable.")),
            { "data-uivm-derived": d.name },
          );
        }))]);
      }
    });
  }

  function renderLoadingPane(navs = getPassiveNavRecords()): void {
    replacePane(schedulerPane, (frag) => {
      const sch = snapshot.scheduler, holds = sch?.activeHolds ?? sch?.activeHoldReasons ?? [], jobs = sch?.jobs ?? [], m = sch?.metrics;
      const commits = navs.filter(n => (n.outcome ?? n.phase) === "committed");
      const timings = commits.flatMap(n => n.timeToUsableMs ?? []).sort((a, b) => a - b);
      const measured = commits.filter(n => n.warmHit !== undefined), latest = commits.at(-1);
      if (latest) append(frag, [
        sec("Recent navigations", plural(commits.length, "commit")),
        div("u-st", [
          kvGrid([
            measured.length > 0 && ["No initial wait", `${measured.filter(n => n.warmHit).length} / ${measured.length}`],
            timings.length > 0 && ["Ready p95", fmtMs(timings[Math.ceil(timings.length * .95) - 1]!)],
          ]),
          div("u-r", [
            sp("u-nm", latest.to ?? latest.requestedRoute),
            sp("u-dm", latest.warmHit ? "Immediately ready" : latest.requiredKeys?.length ? `Waited for ${fmtList(latest.requiredKeys)}` : latest.holdReason),
          ]),
        ], { "data-uivm-navigation-summary": "true" }),
      ]);
      if (sch) {
        const cache = sch.cache;
        const background = jobs.filter(j => j.effectivePriority === "idle" || j.effectivePriority === "background");
        const paused = background.length > 0 && background.every(j => {
          const status = j.status ?? j;
          return status.state === "suspended" && !status.inFlight;
        });
        append(frag, div("u-st", [
          div("u-tp", [sp(paused ? "u-nm u-wn" : "u-nm", paused ? join("Background work paused", holds.join(", ")) : background.length ? "Background work active" : "Background work idle"), sp("u-dm u-m", plural(jobs.length, "job"))]),
          div("u-sg2", [
            statCell("Used", fmtBytes(m?.prefetchedBytesUsed)),
            statCell("Unused", fmtBytes(m?.unusedBytesEvicted ?? m?.prefetchedBytesWasted)),
            statCell("Active", String(m?.activeCuts ?? snapshot.activeCuts.length)),
            statCell("Cached for reuse", String(m?.parkedCuts ?? sch.cache?.parkedViews ?? snapshot.preloadCount)),
          ]),
          cache && div("u-ch2", [
            div("u-tp", [sp("u-dm", "Warm cache"), sp("u-m", join(
              cache.maxViews !== undefined && `${cache.parkedViews ?? 0} / ${cache.maxViews} views`,
              cache.maxBytes !== undefined && `${fmtBytes(cache.estimatedBytes)} / ${fmtBytes(cache.maxBytes)}`,
            ))]),
            div("u-dm", join(m?.promotions !== undefined && plural(m.promotions, "promotion"),
              m?.evictions !== undefined && plural(m.evictions, "eviction"))),
          ]),
        ], { "data-uivm-devtools-scheduler-summary": "true" }));
      }

      for (const w of snapshot.warming ?? []) {
        append(frag, [sec(w.view, w.mode), div("u-st", [
          div("u-dm", w.reason),
          kvGrid([
            ["Lookahead", w.limit + (w.mode === "observe" ? " (suggested " + w.proposed + ")" : "")],
            ["Warm visits", w.hits + " / " + w.visits],
            ["Hover conversions", w.conversions + " / " + w.hovers],
            ["SSE payload", w.payloadBytes ? fmtBytes(w.payloadBytes) : "Unmeasured"],
            w.estimatedBytes !== undefined && ["Estimated payload", fmtBytes(w.estimatedBytes)],
            ["Est. per row", fmtBytes(w.bytesPerRow)],
            ["Reserved", fmtBytes(w.reserved)],
            w.remainingBytes !== undefined && ["Remaining", fmtBytes(w.remainingBytes)],
            ["Unused on eviction", String(Object.values(w.buckets).reduce((n, b) => n + b.samples - b.used, 0))],
          ]),
        ], { "data-uivm-warming": w.mode })]);
      }
      const details = snapshot.listDetails;
      if (details) {
        const leases = details.bindings.flatMap(b => b.leases);
        const blocked = new Set(details.bindings.flatMap(b => b.blocked ? [b.blocked] : []));
        if (details.resolvers.length || leases.length || blocked.size) {
          const names = new Map(jobs.map(j => [j.id, j.view]));
          const reasons = new Map<string, number>();
          for (const lease of leases) {
            const label = join(names.get(lease.jobId), prioLbl(lease.priority), lease.reasons.join(", "));
            reasons.set(label, (reasons.get(label) ?? 0) + 1);
          }
          append(frag, [
            sec("List to detail"),
            div("u-st", [
              ...details.resolvers.map(({ view, coverage: c }) => div("", [
                div("u-tp", [
                  sp("u-nm", c.source && c.source !== view ? `${c.source} → ${view}` : view),
                  sp("u-dm", stLbl(c.state)),
                ]),
                div("u-sb", join(c.freshness, c.reason, c.fields.join(", "))),
              ])),
              ...[...blocked].map(code => div("u-sb u-wn", `Warming blocked · ${code}`)),
              leases.length > 0 && div("u-ch2", [
                sp("u-dm", plural(leases.length, "warming lease")),
                ...Array.from(reasons, ([label, count]) => div("u-sb", join(count > 1 && `${count} ×`, label))),
              ]),
            ], { "data-uivm-devtools-list-detail": "true" }),
          ]);
        }
      }

      append(frag, [
        sec(`Preloading (${jobs.length})`),
        !jobs.length ? div("u-em", "No preloading jobs.") : div("uvdt-list", jobs.map((j) => {
          const js = j.status ?? j, st = js.state ?? "queued";
          const conf = j.confirmedRows ?? js.loadedRows ?? 0, tgt = js.targetRows ?? j.requestedLimit, reqP = j.priority ?? j.requestedPriority;
          const prio = reqP && reqP !== j.effectivePriority ? `${prioLbl(reqP)} → ${prioLbl(j.effectivePriority)}` : prioLbl(j.effectivePriority);
          const rows = tgt !== undefined ? `${conf} of ${tgt} rows` : plural(conf, "row");
          const det = join(j.demandReason && `Trigger · ${j.demandReason}`, j.explanation, j.promotionReason && `Promoted (${j.promotionReason})`,
            js.reason && (pauseLabels[js.reason] ?? js.reason), redactParamLabel(j.params, j.paramsRedacted));
          return card(
            `j:${j.id}`, sp("u-nm", j.view), stLbl(st, "Queued"), tone(st),
            [div("u-sb", [sp("", prio), sp("u-m", rows), js.bytes !== undefined && sp("u-m u-dm", fmtBytes(js.bytes))]), det && div("u-sb u-dm", det)],
            () => [queryLink(j.cutId, j.view), dataBlock("Details", j)], undefined, { "data-uivm-scheduler-job": j.id },
          );
        }), { "data-uivm-devtools-preloading": "true" }),
        sec(`Navigation (${navs.length})`),
        !navs.length ? div("u-em", "No navigations.") : div("uvdt-list", [...navs].reverse().map((n) => {
          const st = n.outcome === "active" ? n.phase : n.outcome ?? n.phase, act = st === "holding" || st === "fallback";
          const rem = n.holdRemainingMs ?? n.remainingMs, bl = n.pendingRequired ?? [], df = n.pendingDeferred ?? [];
          const parts = join(
            act && bl.length ? `Waiting for ${fmtList(bl)}${n.phase === "holding" && rem !== undefined ? ` · ${Math.round(rem)} ms remaining` : ""}`
              : act && n.phase === "holding" && rem !== undefined ? `Waiting · ${Math.round(rem)} ms remaining` : false,
            act && n.holdReason === "code-pending" && "Waiting for route code",
            st === "committed" && n.timeToUsableMs !== undefined && `Ready in ${fmtMs(n.timeToUsableMs)}`,
            !act && n.timeToShellMs !== undefined && `Shell in ${fmtMs(n.timeToShellMs)}`,
            n.holdMs !== undefined && `Wait budget ${n.holdMs} ms`,
            (n.indicatorVisible ?? n.indicatorShown) && "Loading indicator",
            (n.skeletonVisible ?? n.fallbackRevealed) && "Fallback shown",
            n.warmHit && "No initial wait",
            st === "committed" && !n.warmHit && n.requiredKeys?.length && `Waited for ${fmtList(n.requiredKeys)}`,
            n.cacheAdopted && "Cached for reuse",
            n.supersessionReason && `Replaced (${n.supersessionReason})`,
            redactParamLabel(n.params),
          );
          return card(
            `n:${n.navigationId}`,
            sp("u-nm u-m", `#${n.navigationId} ${n.from ?? n.displayedRoute ?? "—"} → ${n.requestedRoute ?? n.to ?? "—"}`),
            stLbl(st, "Idle"), tone(st),
            [div("u-sb", parts || stLbl(n.phase)), df.length > 0 && div("u-sb u-dm", `Deferred: ${fmtList(df)}`)],
            () => [
              kvGrid([kv("Policy", n.policySource), kv("Reason", n.holdReason), kv("Required", n.requiredKeys), kv("Deferred", n.deferredKeys), kv("Waiting on", bl), kv("Loading", df)]),
              st === "committed" && n.timeToUsableMs !== undefined && n.timeToShellMs !== undefined &&
                div("u-nt", `Shell to ready · ${fmtMs(Math.max(0, n.timeToUsableMs - n.timeToShellMs))}`),
              div("u-cs", [...new Set([...(n.requiredKeys ?? bl), ...(n.deferredKeys ?? df)])].map(view =>
                snapshot.activeCuts.some(c => c.view === view) && queryLink(undefined, view, `Inspect ${view}`))),
              dataBlock("Details", n),
            ],
            { "data-uivm-nav-entry": String(n.navigationId) },
          );
        }), { "data-uivm-devtools-nav-lane": "true" }),
      ]);
      // The trace is a ring. Never invent a start time for truncated jobs.
      const trace = sch?.trace ?? [];
      const recent = trace.filter(t => /^(completed|promoted|failed|evicted|cancelled)$/.test(t.event)).slice(-6).reverse();
      if (recent.length) append(frag, [
        sec("Recent preload decisions"),
        div("u-st", recent.map(t => {
          const start = trace.find(e => e.jobId === t.jobId && e.event === "queued");
          return div("u-tp", [
            queryLink(t.cutId, t.view, t.view),
            sp(tone(t.event), join(cap(t.event), start && fmtMs(t.timestamp - start.timestamp))),
          ]);
        })),
      ]);
    });
  }

  function renderStatePane(): void {
    replacePane(statePane, (frag) => {
      const s = snapshot, st = s.status, online = st?.online ?? true, writes = getPendingWrites(s);
      const pend = Math.max(writes.length, st?.pendingMutations ?? 0), queued = st?.queuedMutations ?? 0, out = Math.max(pend, queued);
      const locals: readonly DevtoolsLocalTableDetail[] = s.localTableDetails ?? Object.entries(s.localTables).map(([name, rows]) => ({ name, rows }) as DevtoolsLocalTableDetail);

      append(frag, [
        div("u-st", [
          div("u-tp", [div("u-r", [sp(online ? "u-dt" : "u-dt o"), sp(online ? "u-nm u-ok" : "u-nm u-wn", online ? "Online" : "Offline")]), sp("u-m u-mu", `Sync v${s.lastWatermark}`)]),
          div("u-dm u-nt", online ? "Connected" : "Offline · queueing writes"),
          div("u-sg2", [statCell("Sync", `v${s.lastWatermark}`), statCell("Pending", String(pend)), statCell("Queued", String(queued)), statCell("Cached", String(s.preloadCount))]),
        ], { "data-uivm-devtools-status": online ? "online" : "offline" }),
        sec(`Outstanding writes (${out})`),
        !out ? div("u-dm u-nt", "No outstanding writes.") : [
          writes.length > 0 && div("uvdt-list", writes.map((w) => {
            const isAct = w.kind === "action";
            return card(
              `m:${w.kind}:${w.clientSeq}`,
              div("u-r u-m", [sp("u-wn", isAct ? "Action" : (w.op ?? "Write")), sp("u-nm", isAct ? `${w.action ?? "action"} (#${w.clientSeq})` : `${w.table ?? ""}${w.key ? `:${w.key}` : ""} (#${w.clientSeq})`)]),
              online ? "In flight" : "Queued", "u-wn", [], () => dataBlock("Details", w),
            );
          })),
          (queued > writes.length || (!writes.length && pend > 0)) && div("u-wn u-nt", queued > writes.length ? `${plural(queued, "write")} queued offline.` : `${plural(pend, "write")} in flight.`),
        ],
        !!s.atomicOperations?.length && [
          sec("Atomic operations", String(s.atomicOperations.length)),
          div("uvdt-list", s.atomicOperations.map(op => card(
            "atomic:" + op.operationId, sp("u-m", op.operationId.slice(-12)), op.state,
            op.state === "rejected" ? "u-er" : op.state === "uncertain" || op.state === "pending" ? "u-wn" : "u-ok",
            [plural(op.affectedRows, "row"), op.retryable ? "Retry with same ID" : "No retry"],
            () => kvGrid([
              ["Operation ID", op.operationId],
              ["Created", new Date(op.createdAt).toISOString()],
              ["Replay until", new Date(op.expiresAt).toISOString()],
            ]),
          )), { "data-uivm-atomic-operations": "true" }),
        ],
        sec(`Local data (${locals.length})`),
        !locals.length ? div("u-em", "No local data.") : div("uvdt-list", locals.map((t) => {
          const safeS = t.singleton && isRec(t.sampleRows?.[0]) ? redactTraceValue(t.sampleRows![0]) : undefined;
          const kvs = isRec(safeS) ? Object.entries(safeS).slice(0, 6) : [];
          const traits = join(
            t.singleton ? "Single record" : plural(t.rows, "row"),
            t.persist && (typeof t.persist === "string" ? `Saved locally (${t.persist})` : "Saved locally"),
            t.broadcast && "Shared across tabs",
            t.ownership && t.ownership !== "owned" && t.ownership,
            t.readiness && t.readiness !== "ready" && t.readiness,
          );
          return card(
            `l:${t.name}`, sp("u-nm", t.name === "__uivm_route" ? "Router parameters" : t.name), traits, "",
            [kvs.length > 0 && div("u-sb u-m", kvs.map(([pk, pv]) => sp("", [sp("u-dm", `${pk}: `), compactVal(pv, 24)])))],
            () => {
              const samples = t.sampleRows;
              return [
                kvGrid([kv("Source", t.sourceId), kv("Ownership", t.ownership), kv("Readiness", t.readiness), kv("Runs on", t.execution)]),
                samples?.length ? sample(`l:${t.name}`, t.singleton ? "Current state" : `Sample rows · ${samples.length}`, t.singleton ? samples[0] : samples) : div("u-dm", "Empty."),
              ];
            },
            { "data-uivm-local-table": t.name },
          );
        })),
      ]);
    });
  }

  function renderEventsList(): void {
    replacePane(eventsListEl, (frag) => {
      let errs = 0;
      for (const i of events) if (matchEvFilter(i.event, "errors")) errs++;
      filterBtns.errors.textContent = errs ? `Errors (${errs})` : "Errors";
      const q = activitySearch.value.trim().toLowerCase();
      const vis = events.filter(({ event }) => matchEvFilter(event, eventFilter) &&
        (!q || safeJson(event, 0).toLowerCase().includes(q)));
      show(eventsCapEl, events.length > 0);
      if (events.length) eventsCapEl.textContent = `Showing ${vis.length} of ${events.length} · last ${maxEvents}`;
      if (!vis.length) return append(frag, div("u-em", events.length ? "No matching events." : "No activity yet."));
      frag.appendChild(div("uvdt-list", vis.map((item) => {
        const k = `e:${item.id}`, isExp = expanded.has(k), [head, det] = describeEvent(item.event);
        return div("u-ev", [
          div("uvdt-ev-row", [sp("u-dm u-m", item.time), sp(`u-et ${evTone(item.event)}`, head), det && sp("u-mu", det)], expProps(k, isExp, () => toggleExpanded(k))),
          isExp && div("", [div("u-dm u-m u-sl", `Event: ${item.event.type}`), queryLink(item.event.cutId, item.event.view), dataBlock("Details", item.event)]),
        ], { "data-uivm-event": item.event.type });
      })));
    });
  }

  function renderActivePane(force = false, navRecords?: readonly DevtoolsNavigationRecord[]): void {
    if (!open) return;
    if (!force && (pointer !== undefined || releaseTimer)) return void (deferredPaneSync = true);
    if (tab === "events") return void (force && renderEventsList());
    const navs = navRecords ?? (tab === "scheduler" ? getPassiveNavRecords() : undefined);
    const fp = tabFingerprint(snapshot, tab, navs);
    if (!force && fp === lastPaneFp) return;
    lastPaneFp = fp;
    tab === "cuts" ? renderQueriesList() : tab === "scheduler" ? renderLoadingPane(navs) : renderStatePane();
  }

  function renderOpen(force: boolean, didReset = false, isEventBatch = false): void {
    const navs = getPassiveNavRecords();
    pruneExpanded(navs);
    renderHeader();
    renderTabs(navs);
    renderProfilerBar();
    if (didReset) renderInspectorCard();
    if (isEventBatch && tab === "events") {
      if ((pointer !== undefined || releaseTimer) && !didReset) deferredPaneSync = true;
      else renderEventsList();
    } else renderActivePane(force || didReset, navs);
  }

  function renderShell(returnFocus = false): void {
    if (open) {
      pillBtn.remove();
      if (panelEl.parentNode !== rootEl) rootEl.appendChild(panelEl);
      renderOpen(true, true);
      bodyEl.scrollTop = tabScroll.get(tab) ?? 0;
    } else {
      if (pickerActive) setPickerActive(false);
      panelEl.remove();
      if (pillBtn.parentNode !== rootEl) rootEl.appendChild(pillBtn);
      renderPill();
    }
    applyPosition();
    if (!open && returnFocus) pillBtn.focus({ preventScroll: true });
  }

  const syncPoll = (on = open) => {
    if (on && !pollTimer) unref((pollTimer = setInterval(() => { if (!document.hidden) syncSnapshot(false); }, 600)));
    else if (!on && pollTimer) (clearInterval(pollTimer), (pollTimer = undefined));
  };

  function syncSnapshot(force = false, insp = false, evs = false): void {
    if (unmounted) return;
    if (open) (snapshot = client.inspect(), renderOpen(force, insp, evs));
    else { if (!hasStatusGet) snapshot = client.inspect(); renderPill(); }
  }

  function setOpen(next: boolean): void {
    if (unmounted) return;
    const wasOpen = open;
    const act = document.activeElement;
    const retFocus = wasOpen && !next && (!act || act === document.body || rootEl.contains(act));
    pointer = undefined;
    deferredPaneSync = false;
    clrRel();
    if (wasOpen && !next) tabScroll.set(tab, bodyEl.scrollTop);
    open = next;
    aria(rootEl, "data-open", open);
    if (open) (snapshot = client.inspect(), (lastPaneFp = ""));
    syncPoll();
    renderShell(retFocus);
  }

  renderShell();
  syncPoll();
  targetNode.appendChild(rootEl);
  if (customPos) applyPosition();

  const offWin = hasWin ? listen(window, [
    ["keydown", ((e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (pickerActive) return (e.preventDefault(), e.stopPropagation(), setPickerActive(false));
      if (!open) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") setOpen(false);
    }) as EventListener],
    ["resize", () => { if (customPos) applyPosition(); }],
    ["pointerup", onBodyEnd],
    ["pointercancel", onBodyEnd],
    ["blur", flushDeferred],
  ]) : undefined;

  let pendingRecords: RecordedEvent[] = [], sessionResetPending = false, flushScheduled = false;

  const scheduleFlush = () => {
    if (flushScheduled || unmounted) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      if (unmounted) return;
      const didReset = sessionResetPending;
      sessionResetPending = false;
      const batch = pendingRecords.splice(0).reverse();
      if (didReset) {
        events = []; expanded.clear(); selections.clear(); tabScroll.clear();
        inspectedChain = inspectedMissTarget = null;
        lastPaneFp = activitySearch.value = searchInput.value = viewSearch = "";
        show(clearSearchBtn, false);
        for (const pane of [eventsListEl, viewsListEl, schedulerPane, statePane]) pane.replaceChildren();
      }
      if (batch.length) events = [...batch, ...events].slice(0, maxEvents);
      syncSnapshot(false, didReset, true);
    });
  };

  const unsubEvents = client.subscribeEvents?.((event) => {
    const time = new Date().toISOString().slice(11, 23);
    if (event.type === "session:reset") {
      pendingRecords = [{ id: ++eventSeq, time, event: { type: "session:reset" } }];
      sessionResetPending = true;
    } else pendingRecords.push({ id: ++eventSeq, time, event });
    scheduleFlush();
  });
  const unsubStatus = client.status?.subscribe?.(() => scheduleFlush());

  return {
    recorder,
    refresh: () => syncSnapshot(true),
    setOpen,
    isOpen: () => open,
    setTheme,
    getTheme: () => theme,
    inspectNode: (node: Node | null) => inspectDomNode(node),
    exportTrace: () => recorder.exportRedactedTrace(),
    unmount() {
      if (unmounted) return;
      unmounted = true;
      pendingRecords = [];
      syncPoll(false);
      setPickerActive(false);
      activeDragCleanup?.();
      clearSuppress();
      clrRel();
      offBody();
      offWin?.();
      for (const fn of [unsubEvents, unsubStatus, ownsRecorder ? () => recorder.dispose() : undefined]) try { fn?.(); } catch {}
      rootEl.remove();
    },
  };
}
