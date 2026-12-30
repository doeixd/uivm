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

export interface DevtoolsCutSnapshot {
  readonly cutId: string;
  readonly view: string;
  readonly params: Record<string, readonly unknown[]>;
  readonly watermark: bigint;
  readonly plan: {
    readonly root: string;
    readonly placement: string;
    readonly params: readonly { readonly key: string; readonly table: string; readonly column: string }[];
    readonly server: {
      readonly joins: readonly unknown[];
      readonly includes: readonly unknown[];
      readonly limit?: { readonly count: number; readonly overscan: number };
    };
    readonly client: {
      readonly joins: readonly unknown[];
      readonly includes: readonly unknown[];
    };
  };
  readonly stats: {
    readonly active: boolean;
    readonly visible: number;
    readonly nestedStreams: number;
    readonly nestedEntries: number;
    readonly mirrorRows: number;
  };
  readonly sampleRows?: readonly unknown[];
}

export interface DevtoolsDerivedSnapshot {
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
    readonly policySource?: string;
    readonly supersessionReason?: string;
  };
  getTransitionHistory?(): readonly DevtoolsNavigationRecord[];
}

export interface DevtoolsInspectSnapshot {
  readonly lastWatermark: bigint;
  readonly status?: DevtoolsStatusSnapshot;
  readonly activeCuts: readonly DevtoolsCutSnapshot[];
  readonly derivedViews?: readonly DevtoolsDerivedSnapshot[];
  readonly pendingMutations: readonly {
    readonly clientSeq: number;
    readonly table: string;
    readonly op: string;
    readonly key: string;
  }[];
  readonly localTables: Readonly<Record<string, number>>;
  readonly localTableDetails?: readonly DevtoolsLocalTableDetail[];
  readonly preloadCount: number;
  /** Passive scheduler & warm-cache snapshot (reading never starts or retains queries). */
  readonly scheduler?: DevtoolsSchedulerSnapshot;
  /** Optional passive navigation lane history records. */
  readonly navigationHistory?: readonly DevtoolsNavigationRecord[];
}

export interface DevtoolsClientLike {
  inspect(): DevtoolsInspectSnapshot;
  subscribeEvents?(listener: (event: DevtoolsClientEvent) => void): () => void;
  readonly status?: {
    get?(): DevtoolsStatusSnapshot;
    subscribe(listener: (status: DevtoolsStatusSnapshot) => void): () => void;
  };
}

export interface MountDevtoolsOptions {
  /** DOM target to append the overlay into (defaults to `document.body`). */
  readonly target?: Element | string;
  /** Open the drawer initially. Defaults to `false` (floating launcher). */
  readonly initiallyOpen?: boolean;
  /** Maximum rolling event waterfall entries. Defaults to `100`. */
  readonly maxEvents?: number;
  /** Initial corner position of the floating launcher. Defaults to `"bottom-right"`. */
  readonly position?: "bottom-right" | "bottom-left";
  /** Color theme. Defaults to saved preference, or `"dark"`. */
  readonly theme?: "dark" | "light" | "system";
  /** Optional external TraceRecorder to share with Vite DevTools / CLI adapters. */
  readonly recorder?: TraceRecorder;
  /** Optional router outlet handle for passive Navigation lane inspection. */
  readonly outlet?: DevtoolsOutletLike;
}

export interface DevtoolsHandle {
  /** Shared passive TraceEvent v1 recorder. */
  readonly recorder: TraceRecorder;
  /** Force a snapshot refresh from `client.inspect()`. */
  refresh(): void;
  /** Toggle drawer open/closed state. */
  setOpen(open: boolean): void;
  /** Current open state. */
  isOpen(): boolean;
  /** Switch color theme (`"dark"` or `"light"`). */
  setTheme(theme: "dark" | "light"): void;
  /** Current active theme. */
  getTheme(): "dark" | "light";
  /** Inspect a DOM node using the WeakMap attribution registry. */
  inspectNode(node: Node | null): DomAttributionChain | undefined;
  /** Export a sanitized, JSON-safe TraceEvent v1 trace bundle. */
  exportTrace(): RedactedTraceExport;
  /** Remove the overlay and detach all listeners. */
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

const THEME_STORAGE_KEY = "uivm:devtools:theme";
const POS_STORAGE_KEY = "uivm:devtools:pos";

/* Tailwind Zinc palette (dark + light) with restrained emerald/amber/red status tokens. */
const CSS = `
[data-uivm-devtools],[data-uivm-devtools] *{box-sizing:border-box}
[data-uivm-devtools]{--bg:#09090b;--sf:#18181b;--hv:#27272a;--bd:#27272a;--bh:#3f3f46;--tx:#f4f4f5;--st:#fafafa;--mu:#a1a1aa;--dm:#71717a;--cd:#050507;--cf:#d4d4d8;--ok:#34d399;--wn:#fbbf24;--er:#f87171;--d1:#10b981;--d2:#f59e0b;--d3:#ef4444;--sh:0 16px 40px rgba(0,0,0,.55)}
[data-uivm-devtools][data-theme="light"]{--bg:#fff;--sf:#fafafa;--hv:#f4f4f5;--bd:#e4e4e7;--bh:#d4d4d8;--tx:#18181b;--st:#09090b;--mu:#52525b;--dm:#71717a;--cd:#f4f4f5;--cf:#27272a;--ok:#059669;--wn:#d97706;--er:#dc2626;--sh:0 12px 32px rgba(9,9,11,.12),0 1px 3px rgba(9,9,11,.06)}
.uvdt-root{position:fixed;z-index:999999;font:12px system-ui,-apple-system,sans-serif;color:var(--tx);contain:layout style}
.uvdt-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.uvdt-pill,.uvdt-grip,.uvdt-tab,.uvdt-seg{display:inline-flex;align-items:center}
.uvdt-hdr,.uvdt-prof-bar,.uvdt-row,.uvdt-bar,.uvdt-sec,.uvdt-top{display:flex;align-items:center}
.uvdt-hdr,.uvdt-prof-bar,.uvdt-bar,.uvdt-sec,.uvdt-top{justify-content:space-between}
.uvdt-pill{gap:8px;background:var(--bg);color:var(--tx);border:1px solid var(--bd);border-radius:8px;padding:6px 11px;cursor:grab;font:inherit;box-shadow:var(--sh);user-select:none;touch-action:none}
.uvdt-pill:hover{background:var(--sf);border-color:var(--bh)}
.uvdt-pill.drag,.uvdt-hdr.drag{cursor:grabbing}
.uvdt-grip{color:var(--dm);flex:none}
.uvdt-grip svg{display:block}
.uvdt-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--d1)}
.uvdt-dot.warn{background:var(--d2)}
.uvdt-dot.off{background:var(--d3)}
.uvdt-brand{font-weight:600;color:var(--st)}
.uvdt-muted,.uvdt-sub,.uvdt-sub-r{color:var(--mu)}
.uvdt-dim,.uvdt-stat-l,.uvdt-empty{color:var(--dm)}
.uvdt-ok{color:var(--ok)}
.uvdt-warn{color:var(--wn)}
.uvdt-err{color:var(--er)}
.uvdt-panel{width:460px;max-width:94vw;max-height:74vh;display:flex;flex-direction:column;background:var(--bg);border:1px solid var(--bd);border-radius:10px;box-shadow:var(--sh);overflow:hidden}
.uvdt-panel.wide{width:660px}
.uvdt-hdr,.uvdt-prof-bar{gap:8px;background:var(--sf);border-bottom:1px solid var(--bd)}
.uvdt-hdr{padding:9px 12px;cursor:grab;user-select:none;touch-action:none}
.uvdt-prof-bar,.uvdt-btn,.uvdt-cnt,.uvdt-sub,.uvdt-sub-r,.uvdt-stat-v,.uvdt-pre,.uvdt-seg-btn,.uvdt-ev-row,.uvdt-tbl,.uvdt-chain-step{font-size:11px}
.uvdt-prof-bar{padding:5px 12px}
.uvdt-row{gap:7px;min-width:0}
.uvdt-btn,.uvdt-tab,.uvdt-seg-btn{background:transparent;cursor:pointer;font:inherit}
.uvdt-btn{color:var(--mu);border:1px solid transparent;border-radius:5px;padding:3px 7px}
.uvdt-btn:hover,.uvdt-btn.on{background:var(--hv);color:var(--st)}
.uvdt-btn.on{border-color:var(--bh)}
.uvdt-btn.rec{color:var(--er);border-color:var(--er)}
.uvdt-insp{margin:8px 12px 0;padding:8px 10px;border:1px solid var(--bh);border-radius:8px;background:var(--sf)}
.uvdt-chain{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding-top:6px;border-top:1px solid var(--bd)}
.uvdt-chain-step{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px}
.uvdt-hl{position:fixed;pointer-events:none;z-index:999998;border:2px solid #10b981;background:rgba(16,185,129,.12);border-radius:3px}
.uvdt-tabs{display:flex;gap:14px;padding:0 12px;background:var(--bg);border-bottom:1px solid var(--bd)}
.uvdt-tab{color:var(--dm);border:none;border-bottom:2px solid transparent;padding:8px 2px;margin-bottom:-1px;font-weight:500;gap:5px}
.uvdt-tab:hover{color:var(--tx)}
.uvdt-tab.on{color:var(--st);border-bottom-color:var(--st)}
.uvdt-cnt{color:var(--dm);font-weight:400}
.uvdt-tab.on .uvdt-cnt{color:var(--mu)}
.uvdt-body{padding:10px 12px;overflow-y:auto;flex:1;line-height:1.45}
.uvdt-bar{gap:8px;margin-bottom:8px}
.uvdt-in{flex:1;background:var(--sf);color:var(--tx);border:1px solid var(--bd);border-radius:6px;padding:5px 9px;font:inherit;outline:none}
.uvdt-in::placeholder{color:var(--dm)}
.uvdt-in:focus{border-color:var(--bh)}
.uvdt-sec{font-size:11px;font-weight:500;color:var(--dm);margin:12px 0 6px}
.uvdt-sec:first-child{margin-top:0}
.uvdt-list,.uvdt-status,.uvdt-seg{border:1px solid var(--bd);background:var(--sf)}
.uvdt-list,.uvdt-status{border-radius:8px}
.uvdt-list{overflow:hidden}
.uvdt-card,.uvdt-ev{border-bottom:1px solid var(--bd)}
.uvdt-card:last-child,.uvdt-ev:last-child{border-bottom:none}
.uvdt-ch{display:flex;flex-direction:column;gap:3px;padding:8px 10px;cursor:pointer;user-select:none;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
.uvdt-ch:active,.uvdt-ev:active,.uvdt-tr:active{background:var(--hv)}
@media(hover:hover){.uvdt-ch:hover,.uvdt-ev:hover,.uvdt-tr:hover{background:var(--hv)}}
.uvdt-top{gap:10px}
.uvdt-name{font-weight:500;color:var(--tx);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.uvdt-chev{color:var(--dm);font-size:10px;width:10px;flex:none}
.uvdt-sub{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;padding-left:17px}
.uvdt-sub-r{white-space:nowrap;flex:none}
.uvdt-exp{padding:8px 10px 10px;border-top:1px solid var(--bd);background:var(--bg)}
.uvdt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 12px;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid var(--bd)}
.uvdt-kv-row{display:flex;flex-direction:column;gap:1px}
.uvdt-stat-l,.uvdt-tbl th{font-size:10px}
.uvdt-stat-v{color:var(--tx)}
.uvdt-pre{margin:0;padding:8px;border-radius:6px;background:var(--cd);border:1px solid var(--bd);color:var(--cf);max-height:210px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.uvdt-status{padding:9px 10px;margin-bottom:10px}
.uvdt-sgrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--bd)}
.uvdt-seg{gap:2px;border-radius:6px;padding:2px}
.uvdt-seg-btn{color:var(--mu);border:none;border-radius:4px;padding:2px 8px}
.uvdt-seg-btn:hover{color:var(--st)}
.uvdt-seg-btn.on{background:var(--hv);color:var(--st);font-weight:500}
.uvdt-ev{padding:6px 8px;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
.uvdt-ev-row{display:flex;align-items:baseline;gap:8px}
.uvdt-ev-type{font-weight:500;flex:none}
.uvdt-tbl{width:100%;border-collapse:collapse}
.uvdt-tbl th,.uvdt-tbl td{padding:5px 7px;text-align:left;border-bottom:1px solid var(--bd);vertical-align:top}
.uvdt-tbl th{font-weight:500;color:var(--dm);background:var(--sf)}
.uvdt-tbl tr:last-child td{border-bottom:none}
.uvdt-tr{cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
.uvdt-tr-exp td{padding:8px 10px;background:var(--bg)}
.uvdt-empty{text-align:center;padding:20px 8px}
@media(max-width:640px){
[data-uivm-devtools][data-open="true"]{left:0!important;right:0!important;top:auto!important;bottom:0!important;width:100vw}
[data-uivm-devtools][data-open="true"] .uvdt-panel{width:100vw!important;max-width:100vw!important;height:74dvh;max-height:calc(100dvh - 48px - env(safe-area-inset-top));border-radius:14px 14px 0 0;border-left:none;border-right:none;border-bottom:none;padding-bottom:env(safe-area-inset-bottom)}
.uvdt-pill{padding:5px 9px;gap:6px;font-size:11px;max-width:calc(100vw - 20px)}
.uvdt-pill .uvdt-mono{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.uvdt-hdr{cursor:default;padding:8px 10px;gap:6px}
.uvdt-hdr .uvdt-dim{display:none}
[data-uivm-devtools-wide]{display:none}
.uvdt-btn{min-height:28px;padding:4px 8px}
.uvdt-tabs{overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;gap:12px;padding:0 10px}
.uvdt-tabs::-webkit-scrollbar{display:none}
.uvdt-tab{flex:none;white-space:nowrap;padding:9px 2px}
.uvdt-prof-bar{flex-wrap:wrap;gap:6px;padding:6px 10px}
.uvdt-body{padding:8px 10px;-webkit-overflow-scrolling:touch;overscroll-behavior:contain}
.uvdt-bar{flex-wrap:wrap;gap:6px}
.uvdt-in{font-size:16px;min-height:34px}
.uvdt-sgrid{grid-template-columns:repeat(2,minmax(0,1fr))}
.uvdt-tbl{display:block;overflow-x:auto}
}
`;

function append(parent: Node, child: Child): void {
  if (child === false || child === null || child === undefined) return;
  if (Array.isArray(child)) {
    for (const c of child) append(parent, c);
    return;
  }
  parent.appendChild(
    typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : (child as Node),
  );
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Record<string, unknown>,
  children?: Child,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = String(v);
      else if (k === "style") node.setAttribute("style", String(v));
      else if (k === "onClick" && typeof v === "function") node.addEventListener("click", v as EventListener);
      else if (k === "onInput" && typeof v === "function") node.addEventListener("input", v as EventListener);
      else if (k === "onKeyDown" && typeof v === "function") node.addEventListener("keydown", v as EventListener);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  if (children !== undefined) append(node, children);
  return node;
}

const div = (c?: string, ch?: Child, p?: Record<string, unknown>) => el("div", c ? { class: c, ...p } : p, ch);
const sp = (c?: string, ch?: Child) => el("span", c ? { class: c } : undefined, ch);
const mkBtn = (label: Child, onClick: (e: Event) => void, p?: Record<string, unknown>) =>
  el("button", { type: "button", class: "uvdt-btn", onClick, ...p }, label);
const expProps = (isExp: boolean, onToggle: () => void) => ({
  role: "button",
  tabindex: "0",
  "aria-expanded": isExp ? "true" : "false",
  onClick: onToggle,
  onKeyDown: (e: KeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onToggle();
    }
  },
});

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function resolveInitialTheme(opt?: "dark" | "light" | "system"): Theme {
  if (opt === "dark" || opt === "light") return opt;
  const saved = readStorage(THEME_STORAGE_KEY);
  if (saved === "dark" || saved === "light") return saved;
  if (opt === "system" && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

function safeJson(value: unknown, space = 2): string {
  try {
    return JSON.stringify(redactTraceValue(value), null, space) ?? String(value);
  } catch {
    return String(value);
  }
}

function compactValue(value: unknown, maxLen = 40): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") {
    const s = value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value;
    return JSON.stringify(s);
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value.toString()}n`;
  const raw = safeJson(value, 0);
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
}

function formatParams(params: Record<string, readonly unknown[]>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, vals] of Object.entries(params)) {
    const label = k.includes(".") ? k.slice(k.lastIndexOf(".") + 1) : k;
    const display = vals.length === 1 ? compactValue(vals[0], 24) : compactValue(vals, 24);
    out.push([label, display]);
  }
  return out;
}

function placementLabel(placement: string): string {
  if (placement === "local") return "Local";
  if (placement === "split") return "Split";
  return "Server";
}

function summarizeEvent(event: DevtoolsClientEvent): string {
  switch (event.type) {
    case "cut:mount":
      return `${event.view ?? event.cutId ?? ""}${event.fromPreload ? " (preloaded)" : ""}`;
    case "cut:frame":
      return `${event.view ?? event.cutId ?? ""} · ${event.deltaCount ?? 0} delta(s) · wm:${String(event.watermark ?? 0n)}`;
    case "cut:params":
      return `${event.view ?? event.cutId ?? ""} params updated`;
    case "cut:dispose":
      return `${event.view ?? event.cutId ?? ""} unmounted`;
    case "mutation:send":
      return `#${event.clientSeq ?? "?"} ${event.op ?? ""} ${event.table ?? ""}:${event.key ?? ""}`;
    case "mutation:ack": {
      const outcome = event.ok
        ? "Saved"
        : event.conflict || event.errorTag === "IvmConflictError"
          ? "Conflict"
          : "Rejected";
      return `${outcome} #${event.clientSeq ?? "?"} ${event.table ?? ""}:${event.key ?? ""} · wm:${String(event.watermark ?? 0n)}`;
    }
    case "action:send":
      return `#${event.clientSeq ?? "?"} ${event.action ?? ""}`;
    case "action:ack": {
      const outcome = event.ok ? "OK" : event.errorTag ? `Err:${event.errorTag}` : "Rejected";
      return `${outcome} #${event.clientSeq ?? "?"} ${event.action ?? ""} · wm:${String(event.watermark ?? 0n)}`;
    }
    case "session:reset":
      return "Session reset & caches cleared";
    default:
      return /^(?:preload|scheduler|transition):/.test(event.type)
        ? `${event.view ?? event.cutId ?? "job"} · ${event.type}`
        : safeJson(redactTraceValue(event), 0);
  }
}

const fmtBytes = (n = 0): string => (n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`);

const schedTone = (s: string): string =>
  /^(?:active|running|promoted|completed|committed)$/i.test(s)
    ? "uvdt-ok"
    : /^(?:suspended|parked|holding|fallback)$/i.test(s)
      ? "uvdt-warn"
      : /^(?:failed|cancelled|superseded|error)$/i.test(s)
        ? "uvdt-err"
        : "uvdt-muted";

function redactParamLabel(params?: Readonly<Record<string, unknown>>, redacted?: boolean): string {
  if (redacted) return "params:[redacted]";
  if (!params) return "";
  const keys = Object.keys(redactTraceValue(params) as Record<string, unknown>);
  return keys.length ? `params(${keys.join(",")}):[redacted]` : "params:[redacted]";
}

function eventToneClass(event: DevtoolsClientEvent): string {
  if (event.type === "session:reset") return "uvdt-warn";
  if ((event.type === "mutation:ack" || event.type === "action:ack") && event.ok === false) return "uvdt-err";
  if (event.type === "mutation:ack" || event.type === "action:ack") return "uvdt-ok";
  if (event.type === "mutation:send" || event.type === "action:send") return "uvdt-warn";
  return "uvdt-muted";
}

function matchesEventFilter(event: DevtoolsClientEvent, filter: EventFilter): boolean {
  if (filter === "all") return true;
  if (filter === "writes") return event.type.startsWith("mutation:") || event.type.startsWith("action:");
  if (filter === "views") return event.type.startsWith("cut:");
  return (
    event.type === "session:reset" ||
    ((event.type === "mutation:ack" || event.type === "action:ack") && event.ok === false)
  );
}

function describeHalf(half: {
  readonly joins: readonly unknown[];
  readonly includes: readonly unknown[];
  readonly limit?: { readonly count: number; readonly overscan: number };
}): string {
  const parts: string[] = [];
  if (half.joins.length > 0) parts.push(`${half.joins.length} join${half.joins.length === 1 ? "" : "s"}`);
  if (half.includes.length > 0) parts.push(`${half.includes.length} include${half.includes.length === 1 ? "" : "s"}`);
  if (half.limit) parts.push(`limit ${half.limit.count} (+${half.limit.overscan})`);
  return parts.length > 0 ? parts.join(" · ") : "direct scan";
}

/**
 * Fast, low-allocation fingerprint for the currently visible tab only.
 * Avoids eagerly evaluating lazy `sampleRows` getters on collapsed cards.
 */
function tabFingerprint(
  snap: DevtoolsInspectSnapshot,
  activeTab: TabKey,
  expanded: ReadonlySet<string>,
  navRecords?: readonly DevtoolsNavigationRecord[],
): string {
  const st = snap.status;
  let out = `${snap.lastWatermark}|${st?.online ?? 1}|${st?.queuedMutations ?? 0}|${st?.pendingMutations ?? 0}|${snap.preloadCount}|${snap.pendingMutations.length}`;
  if (activeTab === "cuts") {
    for (const c of snap.activeCuts) {
      out += `|c:${c.cutId}:${c.watermark}:${c.stats.visible}:${c.stats.nestedStreams}:${c.stats.nestedEntries}:${c.stats.mirrorRows}:${safeJson(c.params, 0)}`;
      if (expanded.has(`cut:${c.cutId}`)) out += `:${safeJson(c.sampleRows, 0)}`;
    }
    if (snap.derivedViews) {
      for (const d of snap.derivedViews) {
        out += `|d:${d.name}:${d.visible ?? ""}`;
        if (d.kind === "value" || expanded.has(`derived:${d.name}`)) out += `:${safeJson(d.sample, 0)}`;
      }
    }
  } else if (activeTab === "scheduler") {
    const sch = snap.scheduler, m = sch?.metrics;
    out += `|s:${snap.activeCuts.length}:${sch?.activeHolds ?? sch?.activeHoldReasons}:${m?.prefetchedBytesUsed}:${m?.unusedBytesEvicted ?? m?.prefetchedBytesWasted}:${m?.activeCuts}:${m?.parkedCuts ?? sch?.cache?.parkedViews}`;
    if (sch) for (const j of sch.jobs) {
      const js = j.status ?? j;
      out += `|j:${j.id}:${js.state}:${j.confirmedRows ?? js.loadedRows}/${js.targetRows ?? j.requestedLimit}:${j.effectivePriority}:${j.promotionReason}:${js.reason}:${js.bytes}`;
    }
    const n = navRecords?.at(-1);
    if (n) out += `|n:${navRecords!.length}:${n.navigationId}:${n.phase}:${n.outcome}:${n.holdRemainingMs}:${n.timeToShellMs}:${n.timeToUsableMs}:${n.indicatorVisible ?? n.indicatorShown}:${n.skeletonVisible ?? n.fallbackRevealed}:${n.pendingRequired?.length}:${n.pendingDeferred?.length}:${n.supersessionReason}`;
  } else if (activeTab === "state") {
    for (const m of snap.pendingMutations) out += `|m:${m.clientSeq}:${m.op}:${m.table}:${m.key}`;
    const locals = snap.localTableDetails;
    if (locals) {
      for (const t of locals) {
        out += `|l:${t.name}:${t.rows}:${t.readiness ?? ""}:${t.ownership ?? ""}:${t.execution ?? ""}:${t.singleton ? 1 : 0}:${String(t.persist)}:${t.broadcast ? 1 : 0}`;
        if (t.singleton || expanded.has(`local:${t.name}`)) out += `:${safeJson(t.sampleRows, 0)}`;
      }
    } else {
      for (const [k, v] of Object.entries(snap.localTables)) out += `|l:${k}:${v}`;
    }
  }
  return out;
}

const dotCls = (online: boolean, pending: number): string =>
  !online ? "uvdt-dot off" : pending > 0 ? "uvdt-dot warn" : "uvdt-dot";

function renderDataBlock(title: string, data: unknown): HTMLElement {
  const json = safeJson(data, 2);
  const copyBtn = mkBtn("Copy", (e) => {
    e.stopPropagation();
    try {
      void navigator.clipboard?.writeText(json);
    } catch {}
    copyBtn.textContent = "Copied";
    const t = setTimeout(() => (copyBtn.textContent = "Copy"), 1200);
    (t as { unref?: () => void }).unref?.();
  });
  return div("", [
    div("uvdt-sec", [sp("", title), copyBtn], { style: "margin:0 0 5px" }),
    el("pre", { class: "uvdt-pre uvdt-mono" }, json),
  ]);
}

function statCell(label: string, value: string): HTMLElement {
  return div("uvdt-kv-row", [div("uvdt-stat-l", label), div("uvdt-stat-v uvdt-mono", value)]);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function loadSavedPos(): { x: number; y: number } | null {
  const raw = readStorage(POS_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
    if (typeof parsed.x === "number" && typeof parsed.y === "number" && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function mountDevtools(
  client: DevtoolsClientLike,
  options: MountDevtoolsOptions = {},
): DevtoolsHandle {
  const targetNode =
    typeof options.target === "string"
      ? document.querySelector(options.target)
      : (options.target ?? document.body);
  if (!targetNode) throw new Error("mountDevtools: target element not found");

  const maxEvents = Math.max(10, options.maxEvents ?? 100);
  const pos = options.position ?? "bottom-right";
  const ownsRecorder = !options.recorder;
  const recorder = options.recorder ?? createTraceRecorder(client, { maxEvents: Math.max(maxEvents, 500) });

  const hasStatusGet = typeof client.status?.get === "function";
  let open = Boolean(options.initiallyOpen);
  let theme: Theme = resolveInitialTheme(options.theme);
  let wide = false;
  let tab: TabKey = "cuts";
  let snapshot!: DevtoolsInspectSnapshot;
  if (open || !hasStatusGet) snapshot = client.inspect();
  let lastPaneFp = "";
  let lastPillText = "";
  let lastPillDot = "";
  let events: RecordedEvent[] = [];
  let eventSeq = 0;
  let viewSearch = "";
  let eventFilter: EventFilter = "all";
  const expanded = new Set<string>();
  let pointerDownInBody = false;
  let deferredPaneSync = false;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let unmounted = false;

  // Element picker & attribution inspector state (never stores DOM Node references!)
  let pickerActive = false;
  let inspectedChain: DomAttributionChain | null = null;
  let inspectedMissTarget: string | null = null;
  let highlightEl: HTMLDivElement | null = null;
  let pickerCleanup: (() => void) | undefined;

  // Custom draggable position (null = anchored to default bottom-left / bottom-right corner)
  let customPos: { x: number; y: number } | null = loadSavedPos();
  let suppressNextPillClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | undefined;
  let activeDragCleanup: (() => void) | undefined;
  const clearSuppress = () => {
    if (suppressTimer) {
      clearTimeout(suppressTimer);
      suppressTimer = undefined;
    }
    suppressNextPillClick = false;
  };

  const rootEl = el(
    "div",
    {
      "data-uivm-devtools": "true",
      "data-theme": theme,
      "data-open": open ? "true" : "false",
      class: "uvdt-root",
    },
    el("style", undefined, CSS),
  );

  function applyPosition(clampToViewport = true): void {
    if (!customPos) {
      rootEl.style.top = "auto";
      rootEl.style.bottom = "14px";
      if (pos === "bottom-left") {
        rootEl.style.left = "14px";
        rootEl.style.right = "auto";
      } else {
        rootEl.style.right = "14px";
        rootEl.style.left = "auto";
      }
      return;
    }
    let x = customPos.x;
    let y = customPos.y;
    if (clampToViewport && typeof window !== "undefined") {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      if (vw > 0 && vh > 0) {
        const rect = rootEl.getBoundingClientRect();
        const w = rect.width || (open ? (wide ? 660 : 460) : 200);
        const h = rect.height || (open ? 360 : 34);
        x = clamp(x, 8, Math.max(8, vw - w - 8));
        y = clamp(y, 8, Math.max(8, vh - h - 8));
      }
    }
    rootEl.style.left = `${Math.round(x)}px`;
    rootEl.style.top = `${Math.round(y)}px`;
    rootEl.style.right = "auto";
    rootEl.style.bottom = "auto";
  }

  function attachDrag(handleEl: HTMLElement, isLauncher: boolean): void {
    handleEl.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      // Don't start drag when clicking header action buttons, or on mobile full-width bottom sheet
      if (!isLauncher && ((e.target as HTMLElement | null)?.closest("button") || (typeof window !== "undefined" && window.innerWidth <= 640))) return;
      if (isLauncher) clearSuppress();

      const startX = e.clientX;
      const startY = e.clientY;
      const rect = rootEl.getBoundingClientRect();
      const origLeft = rect.left;
      const origTop = rect.top;
      const dragW = rect.width;
      const dragH = rect.height;
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        if (!moved) {
          moved = true;
          handleEl.classList.add("drag");
        }
        const vw = window.innerWidth || 0;
        const vh = window.innerHeight || 0;
        const maxX = vw > 0 ? Math.max(8, vw - dragW - 8) : origLeft + dx;
        const maxY = vh > 0 ? Math.max(8, vh - dragH - 8) : origTop + dy;
        const nx = clamp(origLeft + dx, 8, maxX);
        const ny = clamp(origTop + dy, 8, maxY);
        customPos = { x: nx, y: ny };
        rootEl.style.left = `${Math.round(nx)}px`;
        rootEl.style.top = `${Math.round(ny)}px`;
        rootEl.style.right = "auto";
        rootEl.style.bottom = "auto";
      };

      const stop = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
        activeDragCleanup = undefined;
        handleEl.classList.remove("drag");
        if (moved) {
          if (isLauncher) {
            clearSuppress();
            suppressNextPillClick = true;
            suppressTimer = setTimeout(clearSuppress, 0);
            (suppressTimer as { unref?: () => void }).unref?.();
          }
          if (customPos) writeStorage(POS_STORAGE_KEY, JSON.stringify(customPos));
        }
      };

      activeDragCleanup?.();
      activeDragCleanup = stop;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    });
  }

  // Collapsed launcher
  const pillDot = el("span", { class: "uvdt-dot" });
  const pillSummary = el("span", { class: "uvdt-muted uvdt-mono" });
  const grip = el("span", { class: "uvdt-grip", "aria-hidden": "true" });
  grip.innerHTML = '<svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor"><path d="M2 1a1 1 0 1 0 0 2 1 1 0 0 0 0-2m4 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2M2 5a1 1 0 1 0 0 2 1 1 0 0 0 0-2m4 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2M2 9a1 1 0 1 0 0 2 1 1 0 0 0 0-2m4 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2"/></svg>';
  const pillBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-pill",
      title: "Open DevTools",
      "data-uivm-devtools-toggle": "true",
      onClick: () => {
        if (suppressNextPillClick) {
          clearSuppress();
          return;
        }
        setOpen(true);
      },
    },
    [grip, pillDot, sp("uvdt-brand", "UIVM"), pillSummary],
  );
  attachDrag(pillBtn, true);

  const hdrDot = sp("uvdt-dot");
  const hdrWm = sp("uvdt-dim uvdt-mono");

  const tabBtns: Record<TabKey, HTMLButtonElement> = {} as Record<TabKey, HTMLButtonElement>;
  const tabCnts: Record<TabKey, HTMLSpanElement> = {} as Record<TabKey, HTMLSpanElement>;

  const tabsRow = el(
    "div",
    { class: "uvdt-tabs" },
    (
      [
        ["cuts", "Views"],
        ["scheduler", "Scheduler"],
        ["state", "State"],
        ["events", "Activity"],
      ] as const
    ).map(([key, label]) => {
      const cnt = el("span", { class: "uvdt-cnt uvdt-mono" }, "0");
      const btn = el(
        "button",
        {
          type: "button",
          "data-uivm-devtools-tab": key,
          class: "uvdt-tab",
          onClick: () => {
            if (tab === key) return;
            tab = key;
            lastPaneFp = "";
            renderTabs();
            renderActivePane(true);
            if (customPos) applyPosition(true);
          },
        },
        [label, cnt],
      );
      tabBtns[key] = btn;
      tabCnts[key] = cnt;
      return btn;
    }),
  );

  // Views pane
  const searchInput = el("input", {
    class: "uvdt-in",
    "data-uivm-devtools-search": "true",
    placeholder: "Filter views…",
    onInput: () => {
      viewSearch = searchInput.value;
      clearSearchBtn.style.display = viewSearch ? "" : "none";
      renderViewsList();
    },
  });
  const clearSearchBtn = mkBtn(
    "Clear",
    () => {
      viewSearch = "";
      searchInput.value = "";
      clearSearchBtn.style.display = "none";
      renderViewsList();
    },
    { style: "display:none" },
  );
  const viewsSearchBar = div("uvdt-bar", [searchInput, clearSearchBtn]);
  const viewsListEl = div();
  const cutsPane = div("", [viewsSearchBar, viewsListEl]);
  const schedulerPane = div();
  const statePane = div();

  const filterBtns: Record<EventFilter, HTMLButtonElement> = {} as Record<EventFilter, HTMLButtonElement>;
  const eventsBar = div("uvdt-bar", [
    div(
      "uvdt-seg",
      ([["all", "All"], ["writes", "Writes"], ["views", "Views"], ["errors", "Errors"]] as const).map(([key, label]) =>
        (filterBtns[key] = mkBtn(label, () => {
          eventFilter = key;
          for (const k of Object.keys(filterBtns) as EventFilter[]) {
            filterBtns[k].className = k === eventFilter ? "uvdt-seg-btn on" : "uvdt-seg-btn";
          }
          renderEventsList();
        }, { "data-uivm-devtools-filter": key, class: key === "all" ? "uvdt-seg-btn on" : "uvdt-seg-btn" })),
      ),
    ),
    mkBtn("Clear", () => {
      events = [];
      renderTabs();
      renderEventsList();
    }, { "data-uivm-devtools-clear": "true" }),
  ]);
  const eventsListEl = div();
  let eventsContainerEl: HTMLElement | null = null;
  const eventsPane = div("", [eventsBar, eventsListEl]);
  const bodyEl = div("uvdt-body", [cutsPane, schedulerPane, statePane, eventsPane]);
  const flushDeferredPane = () => {
    pointerDownInBody = false;
    if (releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = undefined;
    }
    if (deferredPaneSync) {
      deferredPaneSync = false;
      if (open) {
        if (tab === "events") renderEventsList();
        else renderActivePane(false);
      }
    }
  };
  const onBodyPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    pointerDownInBody = true;
    if (releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = undefined;
    }
  };
  const onBodyPointerEnd = () => {
    if (!pointerDownInBody) return;
    if (releaseTimer) clearTimeout(releaseTimer);
    releaseTimer = setTimeout(flushDeferredPane, 80);
    (releaseTimer as { unref?: () => void }).unref?.();
  };
  bodyEl.addEventListener("pointerdown", onBodyPointerDown);
  bodyEl.addEventListener("click", flushDeferredPane);
  bodyEl.addEventListener("contextmenu", flushDeferredPane);
  const inspectorCardEl = div("", undefined, { style: "display:none" });

  function renderInspectorCard(): void {
    if (!open) return;
    if (!inspectedChain && !inspectedMissTarget) {
      inspectorCardEl.style.display = "none";
      inspectorCardEl.replaceChildren();
      return;
    }
    inspectorCardEl.style.display = "";
    const closeBtn = el(
      "button",
      {
        type: "button",
        class: "uvdt-btn",
        title: "Dismiss inspector",
        onClick: () => {
          inspectedChain = null;
          inspectedMissTarget = null;
          renderInspectorCard();
        },
      },
      "✕",
    );

    if (!inspectedChain) {
      inspectorCardEl.replaceChildren(
        div("uvdt-insp", [
          div("uvdt-top", [sp("uvdt-name uvdt-mono", `Picked: ${inspectedMissTarget ?? "unknown"}`), closeBtn]),
          div("uvdt-dim", "No UIVM attribution metadata registered on this node or its ancestors.", { style: "margin-top:4px" }),
        ], { "data-uivm-dt-inspector": "empty" }),
      );
    } else {
      const r = inspectedChain.resolved;
      const summaryRows: HTMLElement[] = [];
      if (r.binding) summaryRows.push(statCell("Binding", r.binding));
      if (r.component || r.surface) summaryRows.push(statCell("Component / Surface", [r.component, r.surface].filter(Boolean).join(" · ")));
      if (r.view) summaryRows.push(statCell("View", r.parentViews?.length ? `${r.view} ← ${r.parentViews.join(" ← ")}` : r.view));
      if (r.fragment || r.relation) summaryRows.push(statCell("Fragment / Relation", [r.fragment, r.relation].filter(Boolean).join(" · ")));
      if (r.cutId || r.placement) summaryRows.push(statCell("Cut / Placement", [r.cutId, r.placement].filter(Boolean).join(" · ")));
      if (r.table || r.key) summaryRows.push(statCell("Table / Key", [r.table, r.key].filter(Boolean).join(":")));
      if (r.source) summaryRows.push(statCell("Source", `${r.source.file}${r.source.line !== undefined ? `:${r.source.line}` : ""}${r.source.column !== undefined ? `:${r.source.column}` : ""}`));

      const chainSteps = inspectedChain.chain.map((entry, idx) => {
        const m = entry.meta;
        const parts = [m.label, m.binding && `binding=${m.binding}`, m.component && `component=${m.component}`, m.surface && `surface=${m.surface}`, m.view && `view=${m.view}`, m.fragment && `fragment=${m.fragment}`, m.relation && `rel=${m.relation}`, m.cutId && `cut=${m.cutId}`].filter(Boolean);
        return div("uvdt-chain-step uvdt-mono", [
          sp("uvdt-dim", idx === 0 ? "Node" : "↑"),
          sp("uvdt-ok", entry.tagName),
          parts.length > 0 && sp("uvdt-muted", parts.join(" · ")),
        ]);
      });

      inspectorCardEl.replaceChildren(
        div("uvdt-insp", [
          div("uvdt-top", [sp("uvdt-name uvdt-mono", `Picked: ${inspectedChain.target}`), closeBtn]),
          summaryRows.length > 0 && div("uvdt-grid", summaryRows, { style: "margin-top:6px;margin-bottom:4px" }),
          div("uvdt-chain", chainSteps),
        ], { "data-uivm-dt-inspector": "true" }),
      );
    }
    if (customPos) applyPosition(true);
  }

  function removeHighlight(): void {
    if (highlightEl) {
      highlightEl.remove();
      highlightEl = null;
    }
  }

  function updateHighlight(target: Element): void {
    if (!highlightEl) {
      highlightEl = el("div", { class: "uvdt-hl", "data-uivm-dt-highlight": "true" });
      document.body.appendChild(highlightEl);
    }
    const rect = target.getBoundingClientRect();
    highlightEl.style.left = `${Math.round(rect.left)}px`;
    highlightEl.style.top = `${Math.round(rect.top)}px`;
    highlightEl.style.width = `${Math.max(0, Math.round(rect.width))}px`;
    highlightEl.style.height = `${Math.max(0, Math.round(rect.height))}px`;
  }

  const pickerBtn = mkBtn("Pick", () => setPickerActive(!pickerActive), {
    "data-uivm-dt-picker": "true",
    "aria-pressed": "false",
  });

  function setPickerActive(next: boolean): void {
    if (pickerActive === next) return;
    pickerActive = next;
    pickerBtn.className = pickerActive ? "uvdt-btn on" : "uvdt-btn";
    pickerBtn.setAttribute("aria-pressed", pickerActive ? "true" : "false");
    pickerBtn.textContent = pickerActive ? "Picking…" : "Pick";

    pickerCleanup?.();
    pickerCleanup = undefined;
    removeHighlight();

    if (!pickerActive || typeof document === "undefined") return;

    const resolveEventTarget = (e: Event): EventTarget | null => {
      if (typeof e.composedPath === "function") {
        const path = e.composedPath();
        if (path.length > 0 && path[0] !== undefined) return path[0];
      }
      return e.target;
    };

    const isInsideDevtools = (n: EventTarget | null): boolean =>
      n instanceof Node && (rootEl.contains(n) || n === highlightEl);

    const onHover = (e: Event) => {
      const rawTarget = resolveEventTarget(e);
      if (isInsideDevtools(rawTarget)) {
        removeHighlight();
        return;
      }
      const hoverEl =
        rawTarget instanceof Element
          ? rawTarget
          : rawTarget instanceof Node
            ? rawTarget.parentElement
            : null;
      if (hoverEl) {
        updateHighlight(hoverEl);
      }
    };

    const onClick = (e: MouseEvent) => {
      const rawTarget = resolveEventTarget(e);
      if (isInsideDevtools(rawTarget)) return;
      e.preventDefault();
      e.stopPropagation();
      const target = rawTarget instanceof Node ? rawTarget : null;
      const chain = inspectDomNode(target);
      if (chain) {
        inspectedChain = chain;
        inspectedMissTarget = null;
      } else {
        inspectedChain = null;
        inspectedMissTarget =
          target instanceof Element ? target.tagName.toLowerCase() : (target?.nodeName ?? "node");
      }
      setPickerActive(false);
      renderInspectorCard();
    };

    document.addEventListener("mouseover", onHover, true);
    document.addEventListener("pointermove", onHover, true);
    document.addEventListener("click", onClick, true);
    pickerCleanup = () => {
      document.removeEventListener("mouseover", onHover, true);
      document.removeEventListener("pointermove", onHover, true);
      document.removeEventListener("click", onClick, true);
      removeHighlight();
    };
  }

  // Profiler bar (Record / Stop, Export Redacted Trace, live summary counters)
  const profileSummaryEl = el("span", { class: "uvdt-dim uvdt-mono", "data-uivm-dt-summary": "true" });
  const profileBtn = mkBtn("Record", () => {
    if (recorder.isProfiling()) recorder.stopProfiling();
    else recorder.startProfiling();
    renderProfilerBar();
  }, { "data-uivm-dt-profile": "true" });
  const exportBtn = mkBtn("Export", () => {
    try {
      void navigator.clipboard?.writeText(safeJson(recorder.exportRedactedTrace(), 2));
    } catch {}
    exportBtn.textContent = "Exported";
    const t = setTimeout(() => (exportBtn.textContent = "Export"), 1200);
    (t as { unref?: () => void }).unref?.();
  }, { "data-uivm-dt-export": "true" });
  const profilerBarEl = div("uvdt-prof-bar", [div("uvdt-row", [profileBtn, exportBtn]), profileSummaryEl]);

  function renderProfilerBar(): void {
    if (!open) return;
    const sum = recorder.getProfileSummary();
    profileBtn.textContent = sum.active ? "Stop" : "Record";
    profileBtn.className = sum.active ? "uvdt-btn rec" : "uvdt-btn";
    profileSummaryEl.textContent = `${sum.totalEvents} ev · ${sum.deltas} Δ · ${fmtBytes(sum.bytes)} · ${sum.rejects} rej`;
  }

  const themeBtn = mkBtn("", () => setTheme(theme === "dark" ? "light" : "dark"), { "data-uivm-devtools-theme": "true" });
  const syncThemeBtn = () => {
    themeBtn.textContent = theme === "dark" ? "Light" : "Dark";
  };
  syncThemeBtn();

  const wideBtn = mkBtn("⤢", () => {
    wide = !wide;
    panelEl.className = wide ? "uvdt-panel wide" : "uvdt-panel";
    wideBtn.textContent = wide ? "⤡" : "⤢";
    applyPosition(true);
  }, { "data-uivm-devtools-wide": "true" });

  const hdrEl = div("uvdt-hdr", [
    div("uvdt-row", [hdrDot, sp("uvdt-brand", "UIVM"), hdrWm]),
    div("uvdt-row", [
      pickerBtn,
      themeBtn,
      mkBtn("Refresh", () => syncSnapshot(true), { "data-uivm-devtools-refresh": "true" }),
      wideBtn,
      mkBtn("✕", () => setOpen(false), { "data-uivm-devtools-close": "true" }),
    ]),
  ]);
  attachDrag(hdrEl, false);

  const panelEl = div("uvdt-panel", [hdrEl, tabsRow, profilerBarEl, inspectorCardEl, bodyEl], { "data-uivm-devtools-panel": "true" });

  const toggleExpanded = (key: string) => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    lastPaneFp = "";
    renderActivePane(true);
    if (customPos) applyPosition(true);
  };

  function setTheme(next: Theme): void {
    if (theme === next) return;
    theme = next;
    rootEl.setAttribute("data-theme", theme);
    syncThemeBtn();
    writeStorage(THEME_STORAGE_KEY, theme);
  }

  function renderPill(): void {
    const st = !open && hasStatusGet ? client.status!.get!() : undefined;
    const online = st ? st.online : (snapshot.status?.online ?? true);
    const pending = st ? st.pendingMutations : snapshot.pendingMutations.length;
    const nextDot = dotCls(online, pending);
    if (nextDot !== lastPillDot) pillDot.className = lastPillDot = nextDot;
    const cuts = st ? st.activeCuts : snapshot.activeCuts.length;
    const derived = st ? 0 : (snapshot.derivedViews?.length ?? 0);
    const parts: string[] = [];
    if (!online) parts.push(`Offline (${st ? st.queuedMutations : snapshot.status?.queuedMutations ?? 0}q)`);
    parts.push(derived > 0 ? `${cuts} cuts +${derived}` : `${cuts} cuts`, `wm:${st ? st.watermark : snapshot.lastWatermark}`);
    if (pending > 0) parts.push(`${pending} pending`);
    const nextText = parts.join(" · ");
    if (nextText !== lastPillText) pillSummary.textContent = lastPillText = nextText;
  }

  function renderHeader(): void {
    hdrDot.className = dotCls(snapshot.status?.online ?? true, snapshot.pendingMutations.length);
    hdrWm.textContent = `wm:${snapshot.lastWatermark.toString()}`;
  }

  function getPassiveNavRecords(): readonly DevtoolsNavigationRecord[] {
    const seen = new Set<number>();
    const out: DevtoolsNavigationRecord[] = [];
    for (const r of [...(snapshot.navigationHistory ?? []), ...(options.outlet?.getTransitionHistory?.() ?? [])]) {
      if (!seen.has(r.navigationId)) (seen.add(r.navigationId), out.push(r));
    }
    const live = options.outlet?.transition?.();
    if (live && live.navigationId > 0 && !seen.has(live.navigationId)) {
      out.push({ ...live, displayedRoute: live.phase === "holding" ? live.from : live.to, requestedRoute: live.to });
    }
    return out;
  }

  function renderTabs(): void {
    const s = snapshot;
    const derived = s.derivedViews?.length ?? 0;
    const jobCount = s.scheduler?.jobs.length ?? 0;
    const navCount = getPassiveNavRecords().length;
    tabCnts.cuts.textContent = derived > 0 ? `${s.activeCuts.length}+${derived}` : String(s.activeCuts.length);
    tabCnts.scheduler.textContent = navCount > 0 ? `${jobCount}+${navCount}` : String(jobCount);
    tabCnts.events.textContent = String(events.length);
    tabCnts.state.textContent =
      s.pendingMutations.length > 0
        ? `${s.pendingMutations.length} pending`
        : String(s.localTableDetails?.length ?? Object.keys(s.localTables).length);
    for (const k of ["cuts", "scheduler", "state", "events"] as const) {
      tabBtns[k].className = k === tab ? "uvdt-tab on" : "uvdt-tab";
    }
    cutsPane.style.display = tab === "cuts" ? "" : "none";
    schedulerPane.style.display = tab === "scheduler" ? "" : "none";
    statePane.style.display = tab === "state" ? "" : "none";
    eventsPane.style.display = tab === "events" ? "" : "none";
  }

  function renderViewsList(): void {
    const scrollTop = bodyEl.scrollTop;
    const s = snapshot;
    const derived = s.derivedViews ?? [];
    viewsSearchBar.style.display = s.activeCuts.length + derived.length >= 2 || viewSearch ? "" : "none";
    const q = viewSearch.trim().toLowerCase();
    const matchText = (parts: readonly string[]) => !q || parts.some((p) => p.toLowerCase().includes(q));
    const cuts = s.activeCuts.filter((c) => matchText([c.view, c.plan.root, c.cutId, ...Object.keys(c.params)]));
    const filteredDerived = derived.filter((d) => matchText([d.name, ...d.sources]));

    const frag = document.createDocumentFragment();
    if (s.activeCuts.length === 0 && derived.length === 0) {
      append(frag, el("div", { class: "uvdt-empty" }, "No active views mounted."));
      viewsListEl.replaceChildren(frag);
      return;
    }
    if (cuts.length === 0 && filteredDerived.length === 0) {
      append(frag, el("div", { class: "uvdt-empty" }, `No views match "${viewSearch}".`));
      viewsListEl.replaceChildren(frag);
      return;
    }

    if (cuts.length > 0) {
      append(frag, div("uvdt-sec", [sp("", `Views (${cuts.length})`), sp("", "Click to inspect")]));
      const list = div("uvdt-list");
      for (const cut of cuts) {
        const cardKey = `cut:${cut.cutId}`;
        const isExp = expanded.has(cardKey);
        const paramPairs = formatParams(cut.params);
        const rightMeta = [placementLabel(cut.plan.placement), `${cut.stats.visible} row${cut.stats.visible === 1 ? "" : "s"}`, cut.stats.nestedStreams > 0 && `${cut.stats.nestedStreams} nested`].filter(Boolean).join(" · ");
        const samples = isExp ? cut.sampleRows : undefined;
        append(
          list,
          div("uvdt-card", [
            div("uvdt-ch", [
              div("uvdt-top", [
                div("uvdt-row", [sp("uvdt-chev", isExp ? "▾" : "▸"), sp("uvdt-name", cut.view)]),
                sp("uvdt-sub-r uvdt-mono", rightMeta),
              ]),
              div("uvdt-sub uvdt-mono", [
                sp("uvdt-dim", `root=${cut.plan.root}`),
                ...paramPairs.map(([k, v]) => sp("", [sp("uvdt-dim", `${k}:`), v])),
              ]),
            ], expProps(isExp, () => toggleExpanded(cardKey))),
            isExp &&
              div("uvdt-exp", [
                div("uvdt-grid", [
                  statCell("Server work", describeHalf(cut.plan.server)),
                  statCell("Client work", describeHalf(cut.plan.client)),
                  statCell("Cut / Watermark", `${cut.cutId} · wm:${cut.watermark.toString()}`),
                  statCell("Mirror / Nested", `${cut.stats.mirrorRows} mirror · ${cut.stats.nestedEntries} nested`),
                ]),
                samples && samples.length > 0
                  ? renderDataBlock(`Rows (${samples.length}${cut.stats.visible > samples.length ? ` of ${cut.stats.visible}` : ""})`, samples)
                  : div("uvdt-dim", "No rows currently match this view."),
              ]),
          ], { "data-uivm-cut": cut.cutId }),
        );
      }
      append(frag, list);
    }

    if (filteredDerived.length > 0) {
      append(frag, div("uvdt-sec", [sp("", `Derived (${filteredDerived.length})`), sp("", "Local · 0 server cuts")]));
      const list = div("uvdt-list");
      for (const d of filteredDerived) {
        const cardKey = `derived:${d.name}`;
        const isExp = expanded.has(cardKey);
        const rightMeta = [d.kind === "value" ? "derived value" : "derived view", d.visible !== undefined && `${d.visible} row${d.visible === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
        const sample = d.kind === "value" || isExp ? d.sample : undefined;
        append(
          list,
          div("uvdt-card", [
            div("uvdt-ch", [
              div("uvdt-top", [
                div("uvdt-row", [sp("uvdt-chev", isExp ? "▾" : "▸"), sp("uvdt-name", d.name)]),
                sp("uvdt-sub-r uvdt-mono", rightMeta),
              ]),
              div("uvdt-sub", [
                sp("uvdt-dim", `from ${d.sources.join(", ") || "local"}`),
                d.kind === "value" && sample !== undefined && sp("uvdt-mono", compactValue(sample, 48)),
              ]),
            ], expProps(isExp, () => toggleExpanded(cardKey))),
            isExp &&
              div("uvdt-exp", sample !== undefined ? renderDataBlock(d.kind === "value" ? "Current value" : "Derived rows", sample) : div("uvdt-dim", "No sample available.")),
          ], { "data-uivm-derived": d.name }),
        );
      }
      append(frag, list);
    }
    viewsListEl.replaceChildren(frag);
    bodyEl.scrollTop = scrollTop;
  }

  function renderStatePane(): void {
    const scrollTop = bodyEl.scrollTop;
    const s = snapshot;
    const st = s.status;
    const localList: readonly DevtoolsLocalTableDetail[] =
      s.localTableDetails ??
      Object.entries(s.localTables).map(([name, rows]) => ({
        name,
        rows,
        persist: false,
        broadcast: false,
        singleton: false,
      }));

    const frag = document.createDocumentFragment();
    if (st) {
      append(
        frag,
        div("uvdt-status", [
          div("uvdt-top", [
            div("uvdt-row", [sp(st.online ? "uvdt-dot" : "uvdt-dot off"), sp(st.online ? "uvdt-name uvdt-ok" : "uvdt-name uvdt-warn", st.online ? "ONLINE" : "OFFLINE")]),
            sp("uvdt-dim", st.online ? "Sync connected" : "Queueing writes locally"),
          ]),
          div("uvdt-sgrid", [
            statCell("Watermark", s.lastWatermark.toString()),
            statCell("Pending", String(st.pendingMutations)),
            statCell("Queued", String(st.queuedMutations)),
            statCell("Preloaded", String(s.preloadCount)),
          ]),
        ], { "data-uivm-devtools-status": st.online ? "online" : "offline" }),
      );
    }

    append(frag, div("uvdt-sec", sp("", `Pending writes (${s.pendingMutations.length})`)));
    if (s.pendingMutations.length === 0) {
      append(frag, div("uvdt-dim", "All writes synced.", { style: "margin-bottom:10px" }));
    } else {
      const list = div("uvdt-list");
      for (const m of s.pendingMutations) {
        const mutKey = `mut:${m.clientSeq}`;
        const isExp = expanded.has(mutKey);
        append(
          list,
          div("uvdt-card", [
            div("uvdt-ch", div("uvdt-row uvdt-mono", [
              sp("uvdt-chev", isExp ? "▾" : "▸"),
              sp("uvdt-warn", m.op),
              sp("", `#${m.clientSeq} ${m.table}:${m.key}`),
            ]), expProps(isExp, () => toggleExpanded(mutKey))),
            isExp && div("uvdt-exp", renderDataBlock("Mutation", m)),
          ]),
        );
      }
      append(frag, list);
    }

    append(frag, div("uvdt-sec", [sp("", `Local state (${localList.length})`), sp("", "Click to inspect")]));
    if (localList.length === 0) {
      append(frag, div("uvdt-empty", "No local tables configured."));
    } else {
      const list = div("uvdt-list");
      for (const t of localList) {
        const cardKey = `local:${t.name}`;
        const isExp = expanded.has(cardKey);
        const samples = t.singleton || isExp ? t.sampleRows : undefined;
        const singletonObj = t.singleton && samples?.[0] && typeof samples[0] === "object" && !Array.isArray(samples[0]) ? (samples[0] as Record<string, unknown>) : undefined;
        const kvEntries = singletonObj ? Object.entries(singletonObj).slice(0, 6) : [];
        const traits = [t.ownership && t.ownership !== "owned" && t.ownership, t.readiness && t.readiness !== "ready" && t.readiness, t.singleton && "singleton", t.persist && (typeof t.persist === "string" ? `persist:${t.persist}` : "persist"), t.broadcast && "broadcast"].filter(Boolean).join(" · ");

        append(
          list,
          div("uvdt-card", [
            div("uvdt-ch", [
              div("uvdt-top", [
                div("uvdt-row", [
                  sp("uvdt-chev", isExp ? "▾" : "▸"),
                  sp("uvdt-name", t.name === "__uivm_route" ? "Router params (__uivm_route)" : [t.name, el("span", { class: "uvdt-dim uvdt-mono", style: "font-weight:400" }, `: ${t.rows} row(s)`)]),
                ]),
                traits && sp("uvdt-sub-r uvdt-mono", traits),
              ]),
              kvEntries.length > 0 && div("uvdt-sub uvdt-mono", kvEntries.map(([k, v]) => sp("", [sp("uvdt-dim", `${k}:`), " ", compactValue(v, 24)]))),
            ], expProps(isExp, () => toggleExpanded(cardKey))),
            isExp &&
              div("uvdt-exp", [
                (t.sourceId || t.ownership || t.readiness) &&
                  div("uvdt-grid", [
                    statCell("Source ID", t.sourceId ?? t.name),
                    statCell("Ownership", t.ownership ?? "owned"),
                    statCell("Readiness", t.readiness ?? "ready"),
                    statCell("Execution", t.execution ?? "client"),
                  ]),
                samples && samples.length > 0
                  ? renderDataBlock(t.singleton ? "Current state" : `Rows (${samples.length})`, t.singleton ? samples[0] : samples)
                  : div("uvdt-dim", "Empty table."),
              ]),
          ], { "data-uivm-local-table": t.name }),
        );
      }
      append(frag, list);
    }
    statePane.replaceChildren(frag);
    bodyEl.scrollTop = scrollTop;
  }

  function buildEventRow(item: RecordedEvent): HTMLElement {
    const evKey = `ev:${item.id}`;
    const isExp = expanded.has(evKey);
    return div("uvdt-ev", [
      div("uvdt-ev-row", [
        sp("uvdt-dim uvdt-mono", item.time),
        sp(`uvdt-ev-type uvdt-mono ${eventToneClass(item.event)}`, item.event.type),
        sp("uvdt-muted", summarizeEvent(item.event)),
      ], expProps(isExp, () => toggleExpanded(evKey))),
      isExp && div("", renderDataBlock("Event payload", item.event), { style: "margin-top:6px" }),
    ], { "data-uivm-event": item.event.type });
  }

  function updateErrorFilterLabel(): void {
    let errCount = 0;
    for (const item of events) {
      if (matchesEventFilter(item.event, "errors")) errCount++;
    }
    filterBtns.errors.textContent = errCount > 0 ? `Errors (${errCount})` : "Errors";
  }

  function renderEventsList(): void {
    const scrollTop = bodyEl.scrollTop;
    updateErrorFilterLabel();
    const visible = events.filter((item) => matchesEventFilter(item.event, eventFilter));
    eventsContainerEl = null;
    if (visible.length === 0) {
      eventsListEl.replaceChildren(
        el(
          "div",
          { class: "uvdt-empty" },
          events.length === 0 ? "No activity recorded yet." : "No events match this filter.",
        ),
      );
      return;
    }
    const list = el("div", { class: "uvdt-list" });
    const frag = document.createDocumentFragment();
    for (const item of visible) frag.appendChild(buildEventRow(item));
    list.appendChild(frag);
    eventsContainerEl = list;
    eventsListEl.replaceChildren(list);
    bodyEl.scrollTop = scrollTop;
  }

  /** O(batch) incremental prepend for live Activity updates without rebuilding the list. */
  function prependEvents(batchNewestFirst: readonly RecordedEvent[]): void {
    updateErrorFilterLabel();
    if (eventFilter !== "all" && events.length >= maxEvents) {
      renderEventsList();
      return;
    }
    const matching = batchNewestFirst.filter((item) => matchesEventFilter(item.event, eventFilter));
    if (matching.length === 0) return;
    if (!eventsContainerEl) {
      renderEventsList();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of matching) frag.appendChild(buildEventRow(item));
    eventsContainerEl.insertBefore(frag, eventsContainerEl.firstChild);
    while (eventsContainerEl.childNodes.length > maxEvents) {
      eventsContainerEl.removeChild(eventsContainerEl.lastChild!);
    }
  }

  function renderSchedulerPane(): void {
    const scrollTop = bodyEl.scrollTop;
    const sch = snapshot.scheduler;
    const holds = sch?.activeHolds ?? sch?.activeHoldReasons ?? [];
    const jobs = sch?.jobs ?? [];
    const navs = getPassiveNavRecords();
    const m = sch?.metrics;
    const frag = document.createDocumentFragment();
    if (sch) {
      append(
        frag,
        div("uvdt-status", [
          div("uvdt-top", [
            sp("uvdt-name", holds.length ? `Holds: ${holds.join(", ")}` : "No foreground holds"),
            sp("uvdt-dim uvdt-mono", `${jobs.length} job(s)`),
          ]),
          div("uvdt-sgrid", [
            statCell("Used", fmtBytes(m?.prefetchedBytesUsed)),
            statCell("Wasted", fmtBytes(m?.unusedBytesEvicted ?? m?.prefetchedBytesWasted)),
            statCell("Active", String(m?.activeCuts ?? snapshot.activeCuts.length)),
            statCell("Parked", String(m?.parkedCuts ?? sch.cache?.parkedViews ?? snapshot.preloadCount)),
          ]),
        ], { "data-uivm-devtools-scheduler-summary": "true" }),
      );
    }

    append(frag, div("uvdt-sec", [sp("", `Scheduler (${jobs.length})`), sp("", "Passive")]));
    if (!jobs.length) {
      append(frag, div("uvdt-empty", "No scheduled preload jobs."));
    } else {
      const tbody = el("tbody");
      for (const j of jobs) {
        const js = j.status ?? j;
        const st = js.state ?? "queued";
        const conf = j.confirmedRows ?? js.loadedRows ?? 0;
        const tgt = js.targetRows ?? j.requestedLimit;
        const reqP = j.priority ?? j.requestedPriority;
        const expl = [j.explanation, j.promotionReason && `promoted:${j.promotionReason}`, js.reason && `reason:${js.reason}`, js.bytes !== undefined && fmtBytes(js.bytes), redactParamLabel(j.params, j.paramsRedacted)].filter(Boolean).join(" · ");
        const jobKey = `job:${j.id}`;
        const isExp = expanded.has(jobKey);
        append(
          tbody,
          el("tr", { class: "uvdt-tr", "data-uivm-scheduler-job": j.id, ...expProps(isExp, () => toggleExpanded(jobKey)) }, [
            el("td", { class: "uvdt-name uvdt-mono" }, `${isExp ? "▾" : "▸"} ${j.view}`),
            el("td", { class: "uvdt-mono uvdt-muted" }, reqP && reqP !== j.effectivePriority ? `${j.effectivePriority} (←${reqP})` : j.effectivePriority),
            el("td", { class: "uvdt-mono" }, tgt !== undefined ? `${conf}/${tgt}` : String(conf)),
            el("td", { class: `uvdt-mono ${schedTone(st)}` }, st[0]!.toUpperCase() + st.slice(1)),
            el("td", { class: "uvdt-muted" }, expl || "—"),
          ]),
        );
        if (isExp) {
          append(
            tbody,
            el("tr", { class: "uvdt-tr-exp" }, el("td", { colspan: "5" }, renderDataBlock("Job details", j))),
          );
        }
      }
      append(
        frag,
        div("uvdt-list", el("table", { class: "uvdt-tbl", "data-uivm-devtools-scheduler-table": "true" }, [
          el("thead", undefined, el("tr", undefined, ["View", "Class", "Confirmed", "State", "Explanation"].map((h) => el("th", undefined, h)))),
          tbody,
        ])),
      );
    }

    append(frag, div("uvdt-sec", [sp("", `Navigation (${navs.length})`), sp("", "Displayed → Requested")]));
    if (!navs.length) {
      append(frag, div("uvdt-empty", "No navigation transitions recorded."));
    } else {
      const list = div("uvdt-list", undefined, { "data-uivm-devtools-nav-lane": "true" });
      for (const n of [...navs].reverse()) {
        const st = n.outcome ?? n.phase;
        const reqD = n.requiredKeys ?? n.pendingRequired ?? [];
        const defD = n.deferredKeys ?? n.pendingDeferred ?? [];
        const meta = [
          n.policySource && `policy:${n.policySource}`,
          n.holdMs !== undefined && `hold:${n.holdMs}ms`,
          n.holdRemainingMs !== undefined && n.phase === "holding" && `rem:${Math.round(n.holdRemainingMs)}ms`,
          n.timeToShellMs !== undefined && `shell:${Math.round(n.timeToShellMs)}ms`,
          n.timeToUsableMs !== undefined && `usable:${Math.round(n.timeToUsableMs)}ms`,
          (n.indicatorVisible ?? n.indicatorShown) && "indicator",
          (n.skeletonVisible ?? n.fallbackRevealed) && "skeleton",
          n.warmHit && "warm",
          n.cacheAdopted && "adopted",
          n.supersessionReason && `superseded:${n.supersessionReason}`,
          redactParamLabel(n.params),
        ].filter(Boolean).join(" · ");
        const deps = [reqD.length && `req:[${reqD.join(",")}]`, defD.length && `def:[${defD.join(",")}]`].filter(Boolean).join(" · ");
        const navKey = `nav:${n.navigationId}`;
        const isExp = expanded.has(navKey);
        append(
          list,
          div("uvdt-card", [
            div("uvdt-ch", [
              div("uvdt-top", [
                div("uvdt-row", [
                  sp("uvdt-chev", isExp ? "▾" : "▸"),
                  sp("uvdt-name uvdt-mono", `#${n.navigationId} ${n.displayedRoute ?? n.from ?? "(none)"} → ${n.requestedRoute ?? n.to ?? "(unknown)"}`),
                ]),
                sp(`uvdt-sub-r uvdt-mono ${schedTone(st)}`, st),
              ]),
              div("uvdt-sub uvdt-mono", meta || n.phase),
              deps && div("uvdt-sub uvdt-mono", deps),
            ], expProps(isExp, () => toggleExpanded(navKey))),
            isExp && div("uvdt-exp", renderDataBlock("Transition details", n)),
          ], { "data-uivm-nav-entry": String(n.navigationId) }),
        );
      }
      append(frag, list);
    }

    schedulerPane.replaceChildren(frag);
    bodyEl.scrollTop = scrollTop;
  }

  function renderActivePane(force = false): void {
    if (!open) return;
    if (!force && pointerDownInBody) {
      deferredPaneSync = true;
      return;
    }
    if (tab === "events") {
      if (force) renderEventsList();
      return;
    }
    const navRecords = tab === "scheduler" ? getPassiveNavRecords() : undefined;
    const fp = tabFingerprint(snapshot, tab, expanded, navRecords);
    if (!force && fp === lastPaneFp) return;
    lastPaneFp = fp;
    if (tab === "cuts") renderViewsList();
    else if (tab === "scheduler") renderSchedulerPane();
    else renderStatePane();
  }

  function renderShell(): void {
    if (open) {
      if (pillBtn.parentNode === rootEl) rootEl.removeChild(pillBtn);
      if (panelEl.parentNode !== rootEl) rootEl.appendChild(panelEl);
      renderHeader();
      renderTabs();
      renderProfilerBar();
      renderInspectorCard();
      renderActivePane(true);
      applyPosition(true);
    } else {
      if (pickerActive) setPickerActive(false);
      if (panelEl.parentNode === rootEl) rootEl.removeChild(panelEl);
      if (pillBtn.parentNode !== rootEl) rootEl.appendChild(pillBtn);
      renderPill();
      applyPosition(true);
    }
  }

  function setPolling(active: boolean): void {
    if (active && !pollTimer) {
      pollTimer = setInterval(() => {
        if (typeof document !== "undefined" && document.hidden) return;
        syncSnapshot(false);
      }, 600);
      (pollTimer as { unref?: () => void }).unref?.();
    } else if (!active && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  function syncSnapshot(force = false): void {
    if (unmounted) return;
    if (open) {
      snapshot = client.inspect();
      renderHeader();
      renderTabs();
      renderProfilerBar();
      renderActivePane(force);
    } else {
      if (!hasStatusGet) snapshot = client.inspect();
      renderPill();
    }
  }

  function setOpen(next: boolean): void {
    if (unmounted) return;
    pointerDownInBody = false;
    deferredPaneSync = false;
    if (releaseTimer) {
      clearTimeout(releaseTimer);
      releaseTimer = undefined;
    }
    open = next;
    rootEl.setAttribute("data-open", open ? "true" : "false");
    if (open) {
      snapshot = client.inspect();
      lastPaneFp = "";
    }
    setPolling(open);
    renderShell();
  }

  renderShell();
  if (open) setPolling(true);
  targetNode.appendChild(rootEl);
  if (customPos) applyPosition(true);

  let onKeyDown: ((e: KeyboardEvent) => void) | undefined;
  let onResize: (() => void) | undefined;
  if (typeof window !== "undefined") {
    onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (pickerActive) {
        e.preventDefault();
        e.stopPropagation();
        setPickerActive(false);
        return;
      }
      if (!open) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      setOpen(false);
    };
    onResize = () => {
      if (customPos) applyPosition(true);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    window.addEventListener("pointerup", onBodyPointerEnd);
    window.addEventListener("pointercancel", onBodyPointerEnd);
    window.addEventListener("blur", flushDeferredPane);
  }

  let unsubEvents: (() => void) | undefined;
  if (client.subscribeEvents) {
    let pendingRecords: RecordedEvent[] = [];
    let scheduled = false;
    let disposed = false;
    const rawUnsub = client.subscribeEvents((event) => {
      const time = new Date().toISOString().slice(11, 23);
      pendingRecords.push({ id: ++eventSeq, time, event });
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (disposed || unmounted) return;
        const batch = pendingRecords.splice(0).reverse();
        if (batch.length > 0) {
          events = [...batch, ...events].slice(0, maxEvents);
        }
        if (open) {
          snapshot = client.inspect();
          renderHeader();
          renderTabs();
          renderProfilerBar();
          if (tab === "events") {
            if (pointerDownInBody) deferredPaneSync = true;
            else prependEvents(batch);
          } else {
            renderActivePane(false);
          }
        } else {
          if (!hasStatusGet) snapshot = client.inspect();
          renderPill();
        }
      });
    });
    unsubEvents = () => {
      disposed = true;
      pendingRecords = [];
      rawUnsub();
    };
  }

  let unsubStatus: (() => void) | undefined;
  if (client.status && typeof client.status.subscribe === "function") {
    let statusScheduled = false;
    let statusDisposed = false;
    const rawUnsub = client.status.subscribe(() => {
      if (statusScheduled || statusDisposed) return;
      statusScheduled = true;
      queueMicrotask(() => {
        statusScheduled = false;
        if (statusDisposed || unmounted) return;
        syncSnapshot(false);
      });
    });
    unsubStatus = () => {
      statusDisposed = true;
      rawUnsub();
    };
  }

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
      setPolling(false);
      setPickerActive(false);
      activeDragCleanup?.();
      clearSuppress();
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = undefined;
      }
      bodyEl.removeEventListener("contextmenu", flushDeferredPane);
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerup", onBodyPointerEnd);
        window.removeEventListener("pointercancel", onBodyPointerEnd);
        window.removeEventListener("blur", flushDeferredPane);
        if (onKeyDown) {
          window.removeEventListener("keydown", onKeyDown);
          onKeyDown = undefined;
        }
        if (onResize) {
          window.removeEventListener("resize", onResize);
          onResize = undefined;
        }
      }
      try {
        unsubEvents?.();
      } catch {
        /* ignore */
      }
      try {
        unsubStatus?.();
      } catch {
        /* ignore */
      }
      if (ownsRecorder) {
        try {
          recorder.dispose();
        } catch {
          /* ignore */
        }
      }
      unsubEvents = undefined;
      unsubStatus = undefined;
      rootEl.remove();
    },
  };
}
