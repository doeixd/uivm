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
}

export interface DevtoolsClientLike {
  inspect(): DevtoolsInspectSnapshot;
  subscribeEvents?(listener: (event: DevtoolsClientEvent) => void): () => void;
  readonly status?: {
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
type TabKey = "cuts" | "state" | "events";
type EventFilter = "all" | "writes" | "views" | "errors";
type Child = Node | string | number | false | null | undefined | readonly Child[];

const THEME_STORAGE_KEY = "uivm:devtools:theme";
const POS_STORAGE_KEY = "uivm:devtools:pos";

/* Tailwind Zinc palette (dark + light) with restrained emerald/amber/red status tokens. */
const CSS = `
[data-uivm-devtools],[data-uivm-devtools] *{box-sizing:border-box}
[data-uivm-devtools]{--dt-bg:#09090b;--dt-surface:#18181b;--dt-hover:#27272a;--dt-border:#27272a;--dt-border-hi:#3f3f46;--dt-text:#f4f4f5;--dt-strong:#fafafa;--dt-muted:#a1a1aa;--dt-dim:#71717a;--dt-code:#050507;--dt-code-fg:#d4d4d8;--dt-ok:#34d399;--dt-warn:#fbbf24;--dt-err:#f87171;--dt-dot-ok:#10b981;--dt-dot-warn:#f59e0b;--dt-dot-off:#ef4444;--dt-shadow:0 16px 40px rgba(0,0,0,.55)}
[data-uivm-devtools][data-theme="light"]{--dt-bg:#ffffff;--dt-surface:#fafafa;--dt-hover:#f4f4f5;--dt-border:#e4e4e7;--dt-border-hi:#d4d4d8;--dt-text:#18181b;--dt-strong:#09090b;--dt-muted:#52525b;--dt-dim:#71717a;--dt-code:#f4f4f5;--dt-code-fg:#27272a;--dt-ok:#059669;--dt-warn:#d97706;--dt-err:#dc2626;--dt-dot-ok:#10b981;--dt-dot-warn:#f59e0b;--dt-dot-off:#ef4444;--dt-shadow:0 12px 32px rgba(9,9,11,.12),0 1px 3px rgba(9,9,11,.06)}
.uvdt-root{position:fixed;z-index:999999;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12px;color:var(--dt-text);-webkit-font-smoothing:antialiased;contain:layout style}
.uvdt-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}
.uvdt-pill{display:inline-flex;align-items:center;gap:8px;background:var(--dt-bg);color:var(--dt-text);border:1px solid var(--dt-border);border-radius:8px;padding:6px 11px;cursor:grab;font:inherit;box-shadow:var(--dt-shadow);user-select:none;touch-action:none;transition:border-color .12s,background .12s}
.uvdt-pill:hover{background:var(--dt-surface);border-color:var(--dt-border-hi)}
.uvdt-pill.drag{cursor:grabbing}
.uvdt-grip{color:var(--dt-dim);display:inline-flex;align-items:center;justify-content:center;flex:none}
.uvdt-grip svg{display:block}
.uvdt-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dt-dot-ok)}
.uvdt-dot.warn{background:var(--dt-dot-warn)}
.uvdt-dot.off{background:var(--dt-dot-off)}
.uvdt-brand{font-weight:600;color:var(--dt-strong);letter-spacing:-.01em}
.uvdt-muted{color:var(--dt-muted)}
.uvdt-dim{color:var(--dt-dim)}
.uvdt-ok{color:var(--dt-ok)}
.uvdt-warn{color:var(--dt-warn)}
.uvdt-err{color:var(--dt-err)}
.uvdt-panel{width:460px;max-width:94vw;max-height:74vh;display:flex;flex-direction:column;background:var(--dt-bg);border:1px solid var(--dt-border);border-radius:10px;box-shadow:var(--dt-shadow);overflow:hidden;transition:width .15s}
.uvdt-panel.wide{width:660px}
.uvdt-hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;background:var(--dt-surface);border-bottom:1px solid var(--dt-border);cursor:grab;user-select:none;touch-action:none}
.uvdt-hdr.drag{cursor:grabbing}
.uvdt-row{display:flex;align-items:center;gap:7px;min-width:0}
.uvdt-btn{background:transparent;color:var(--dt-muted);border:1px solid transparent;border-radius:5px;padding:3px 7px;cursor:pointer;font:inherit;font-size:11px;transition:background .12s,color .12s}
.uvdt-btn:hover{background:var(--dt-hover);color:var(--dt-strong)}
.uvdt-btn.on{background:var(--dt-hover);color:var(--dt-strong);border-color:var(--dt-border-hi)}
.uvdt-btn.rec{color:var(--dt-err);border-color:var(--dt-err)}
.uvdt-prof-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 12px;background:var(--dt-surface);border-bottom:1px solid var(--dt-border);font-size:11px}
.uvdt-insp{margin:8px 12px 0;padding:8px 10px;border:1px solid var(--dt-border-hi);border-radius:8px;background:var(--dt-surface)}
.uvdt-chain{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding-top:6px;border-top:1px solid var(--dt-border)}
.uvdt-chain-step{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;font-size:11px}
.uvdt-hl{position:fixed;pointer-events:none;z-index:999998;border:2px solid #10b981;background:rgba(16,185,129,.12);border-radius:3px;transition:all .05s}
.uvdt-tabs{display:flex;gap:14px;padding:0 12px;background:var(--dt-bg);border-bottom:1px solid var(--dt-border)}
.uvdt-tab{background:transparent;color:var(--dt-dim);border:none;border-bottom:2px solid transparent;padding:8px 2px;margin-bottom:-1px;cursor:pointer;font:inherit;font-size:12px;font-weight:500;display:inline-flex;align-items:center;gap:5px;transition:color .12s,border-color .12s}
.uvdt-tab:hover{color:var(--dt-text)}
.uvdt-tab.on{color:var(--dt-strong);border-bottom-color:var(--dt-strong)}
.uvdt-cnt{font-size:11px;color:var(--dt-dim);font-weight:400}
.uvdt-tab.on .uvdt-cnt{color:var(--dt-muted)}
.uvdt-body{padding:10px 12px;overflow-y:auto;flex:1;line-height:1.45;scrollbar-width:thin;scrollbar-color:var(--dt-border-hi) transparent}
.uvdt-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.uvdt-in{flex:1;background:var(--dt-surface);color:var(--dt-text);border:1px solid var(--dt-border);border-radius:6px;padding:5px 9px;font:inherit;font-size:12px;outline:none}
.uvdt-in::placeholder{color:var(--dt-dim)}
.uvdt-in:focus{border-color:var(--dt-border-hi)}
.uvdt-sec{font-size:11px;font-weight:500;color:var(--dt-dim);margin:12px 0 6px;display:flex;align-items:center;justify-content:space-between}
.uvdt-sec:first-child{margin-top:0}
.uvdt-list{border:1px solid var(--dt-border);border-radius:8px;overflow:hidden;background:var(--dt-surface)}
.uvdt-card{border-bottom:1px solid var(--dt-border)}
.uvdt-card:last-child{border-bottom:none}
.uvdt-ch{display:flex;flex-direction:column;gap:3px;padding:8px 10px;cursor:pointer;user-select:none;transition:background .1s}
.uvdt-ch:hover{background:var(--dt-hover)}
.uvdt-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.uvdt-name{font-weight:500;color:var(--dt-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.uvdt-chev{color:var(--dt-dim);font-size:10px;width:10px;flex:none}
.uvdt-sub{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;padding-left:17px;font-size:11px;color:var(--dt-muted)}
.uvdt-sub-r{font-size:11px;color:var(--dt-muted);white-space:nowrap;flex:none}
.uvdt-exp{padding:8px 10px 10px;border-top:1px solid var(--dt-border);background:var(--dt-bg)}
.uvdt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 12px;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid var(--dt-border)}
.uvdt-kv-row{display:flex;flex-direction:column;gap:1px}
.uvdt-stat-l{font-size:10px;color:var(--dt-dim)}
.uvdt-stat-v{font-size:11px;color:var(--dt-text)}
.uvdt-pre{margin:0;padding:8px;border-radius:6px;background:var(--dt-code);border:1px solid var(--dt-border);color:var(--dt-code-fg);font-size:11px;line-height:1.45;max-height:210px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.uvdt-status{border:1px solid var(--dt-border);border-radius:8px;padding:9px 10px;margin-bottom:10px;background:var(--dt-surface)}
.uvdt-sgrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dt-border)}
.uvdt-seg{display:inline-flex;gap:2px;background:var(--dt-surface);border:1px solid var(--dt-border);border-radius:6px;padding:2px}
.uvdt-seg-btn{background:transparent;color:var(--dt-muted);border:none;border-radius:4px;padding:2px 8px;cursor:pointer;font:inherit;font-size:11px}
.uvdt-seg-btn:hover{color:var(--dt-strong)}
.uvdt-seg-btn.on{background:var(--dt-hover);color:var(--dt-strong);font-weight:500}
.uvdt-ev{border-bottom:1px solid var(--dt-border);padding:6px 8px;cursor:pointer}
.uvdt-ev:last-child{border-bottom:none}
.uvdt-ev:hover{background:var(--dt-hover)}
.uvdt-ev-row{display:flex;align-items:baseline;gap:8px;font-size:11px}
.uvdt-ev-type{font-weight:500;flex:none}
.uvdt-empty{text-align:center;color:var(--dt-dim);padding:20px 8px}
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
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  if (children !== undefined) append(node, children);
  return node;
}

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
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(
        value,
        (_k, v) => {
          if (typeof v === "bigint") return `${v.toString()}n`;
          if (v instanceof Map) return Object.fromEntries(v);
          if (v instanceof Set) return [...v];
          if (v && typeof v === "object") {
            if (seen.has(v)) return "[Circular]";
            seen.add(v);
          }
          return v;
        },
        space,
      ) ?? String(value)
    );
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
      return safeJson(redactTraceValue(event), 0);
  }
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
): string {
  const st = snap.status;
  let out = `${snap.lastWatermark}|${st?.online ?? 1}|${st?.queuedMutations ?? 0}|${st?.pendingMutations ?? 0}|${snap.preloadCount}|${snap.pendingMutations.length}`;
  if (activeTab === "cuts") {
    for (const c of snap.activeCuts) {
      out += `|c:${c.cutId}:${c.watermark}:${c.stats.visible}:${c.stats.nestedEntries}:${safeJson(c.params, 0)}`;
      if (expanded.has(`cut:${c.cutId}`)) out += `:${safeJson(c.sampleRows, 0)}`;
    }
    if (snap.derivedViews) {
      for (const d of snap.derivedViews) {
        out += `|d:${d.name}:${d.visible ?? ""}`;
        if (d.kind === "value" || expanded.has(`derived:${d.name}`)) out += `:${safeJson(d.sample, 0)}`;
      }
    }
  } else if (activeTab === "state") {
    for (const m of snap.pendingMutations) out += `|m:${m.clientSeq}:${m.op}:${m.table}:${m.key}`;
    const locals = snap.localTableDetails;
    if (locals) {
      for (const t of locals) {
        out += `|l:${t.name}:${t.rows}`;
        if (t.singleton || expanded.has(`local:${t.name}`)) out += `:${safeJson(t.sampleRows, 0)}`;
      }
    } else {
      for (const [k, v] of Object.entries(snap.localTables)) out += `|l:${k}:${v}`;
    }
  }
  return out;
}

function dotClass(snap: DevtoolsInspectSnapshot): string {
  if (snap.status && !snap.status.online) return "uvdt-dot off";
  if (snap.pendingMutations.length > 0) return "uvdt-dot warn";
  return "uvdt-dot";
}

function renderDataBlock(title: string, data: unknown): HTMLElement {
  const json = safeJson(redactTraceValue(data), 2);
  const copyBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      onClick: (e: Event) => {
        e.stopPropagation();
        try {
          void navigator.clipboard?.writeText(json);
        } catch {
          /* ignore in headless environments */
        }
        copyBtn.textContent = "Copied";
        const t = setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1200);
        (t as { unref?: () => void }).unref?.();
      },
    },
    "Copy",
  );
  return el("div", undefined, [
    el("div", { class: "uvdt-sec", style: "margin:0 0 5px" }, [el("span", undefined, title), copyBtn]),
    el("pre", { class: "uvdt-pre uvdt-mono" }, json),
  ]);
}

function statCell(label: string, value: string): HTMLElement {
  return el("div", { class: "uvdt-kv-row" }, [
    el("div", { class: "uvdt-stat-l" }, label),
    el("div", { class: "uvdt-stat-v uvdt-mono" }, value),
  ]);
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

  let open = Boolean(options.initiallyOpen);
  let theme: Theme = resolveInitialTheme(options.theme);
  let wide = false;
  let tab: TabKey = "cuts";
  let snapshot: DevtoolsInspectSnapshot = client.inspect();
  let lastPaneFp = "";
  let lastPillText = "";
  let lastPillDot = "";
  let events: RecordedEvent[] = [];
  let eventSeq = 0;
  let viewSearch = "";
  let eventFilter: EventFilter = "all";
  const expanded = new Set<string>();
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
  let activeDragCleanup: (() => void) | undefined;

  const rootEl = el(
    "div",
    {
      "data-uivm-devtools": "true",
      "data-theme": theme,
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
      // Don't start drag when clicking header action buttons
      if (!isLauncher && (e.target as HTMLElement | null)?.closest("button")) return;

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
          if (isLauncher) suppressNextPillClick = true;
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
  grip.innerHTML =
    '<svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor"><circle cx="2" cy="2" r="1"/><circle cx="6" cy="2" r="1"/><circle cx="2" cy="6" r="1"/><circle cx="6" cy="6" r="1"/><circle cx="2" cy="10" r="1"/><circle cx="6" cy="10" r="1"/></svg>';
  const pillBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-pill",
      title: "Click to open UIVM DevTools · Drag to move",
      "data-uivm-devtools-toggle": "true",
      onClick: () => {
        if (suppressNextPillClick) {
          suppressNextPillClick = false;
          return;
        }
        setOpen(true);
      },
    },
    [grip, pillDot, el("span", { class: "uvdt-brand" }, "UIVM"), pillSummary],
  );
  attachDrag(pillBtn, true);

  // Open drawer shell
  const hdrDot = el("span", { class: "uvdt-dot" });
  const hdrWm = el("span", { class: "uvdt-dim uvdt-mono", title: "Server commit watermark" });

  const tabBtns: Record<TabKey, HTMLButtonElement> = {} as Record<TabKey, HTMLButtonElement>;
  const tabCnts: Record<TabKey, HTMLSpanElement> = {} as Record<TabKey, HTMLSpanElement>;

  const tabsRow = el(
    "div",
    { class: "uvdt-tabs" },
    (
      [
        ["cuts", "Views"],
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
  const clearSearchBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      style: "display:none",
      onClick: () => {
        viewSearch = "";
        searchInput.value = "";
        clearSearchBtn.style.display = "none";
        renderViewsList();
      },
    },
    "Clear",
  );
  const viewsSearchBar = el("div", { class: "uvdt-bar" }, [searchInput, clearSearchBtn]);
  const viewsListEl = el("div");
  const cutsPane = el("div", undefined, [viewsSearchBar, viewsListEl]);

  // State pane
  const statePane = el("div");

  // Activity pane
  const filterBtns: Record<EventFilter, HTMLButtonElement> = {} as Record<EventFilter, HTMLButtonElement>;
  const eventsBar = el("div", { class: "uvdt-bar" }, [
    el(
      "div",
      { class: "uvdt-seg" },
      (
        [
          ["all", "All"],
          ["writes", "Writes"],
          ["views", "Views"],
          ["errors", "Errors"],
        ] as const
      ).map(([key, label]) => {
        const btn = el(
          "button",
          {
            type: "button",
            "data-uivm-devtools-filter": key,
            class: key === "all" ? "uvdt-seg-btn on" : "uvdt-seg-btn",
            onClick: () => {
              eventFilter = key;
              for (const k of Object.keys(filterBtns) as EventFilter[]) {
                filterBtns[k].className = k === eventFilter ? "uvdt-seg-btn on" : "uvdt-seg-btn";
              }
              renderEventsList();
            },
          },
          label,
        );
        filterBtns[key] = btn;
        return btn;
      }),
    ),
    el(
      "button",
      {
        type: "button",
        class: "uvdt-btn",
        "data-uivm-devtools-clear": "true",
        onClick: () => {
          events = [];
          renderTabs();
          renderEventsList();
        },
      },
      "Clear",
    ),
  ]);
  const eventsListEl = el("div");
  let eventsContainerEl: HTMLElement | null = null;
  const eventsPane = el("div", undefined, [eventsBar, eventsListEl]);

  const bodyEl = el("div", { class: "uvdt-body" }, [cutsPane, statePane, eventsPane]);

  const inspectorCardEl = el("div", { style: "display:none" });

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
        el("div", { class: "uvdt-insp", "data-uivm-dt-inspector": "empty" }, [
          el("div", { class: "uvdt-top" }, [
            el("span", { class: "uvdt-name uvdt-mono" }, `Picked: ${inspectedMissTarget ?? "unknown"}`),
            closeBtn,
          ]),
          el("div", { class: "uvdt-dim", style: "margin-top:4px" }, "No UIVM attribution metadata registered on this node or its ancestors."),
        ]),
      );
      return;
    }

    const r = inspectedChain.resolved;
    const summaryRows: HTMLElement[] = [];
    if (r.binding) summaryRows.push(statCell("Binding", r.binding));
    if (r.component || r.surface) summaryRows.push(statCell("Component / Surface", [r.component, r.surface].filter(Boolean).join(" · ")));
    if (r.view) {
      const viewsLabel = r.parentViews?.length ? `${r.view} ← ${r.parentViews.join(" ← ")}` : r.view;
      summaryRows.push(statCell("View", viewsLabel));
    }
    if (r.fragment || r.relation) {
      summaryRows.push(statCell("Fragment / Relation", [r.fragment, r.relation].filter(Boolean).join(" · ")));
    }
    if (r.cutId || r.placement) {
      summaryRows.push(statCell("Cut / Placement", [r.cutId, r.placement].filter(Boolean).join(" · ")));
    }
    if (r.table || r.key) {
      summaryRows.push(statCell("Table / Key", [r.table, r.key].filter(Boolean).join(":")));
    }
    if (r.source) {
      const loc = `${r.source.file}${r.source.line !== undefined ? `:${r.source.line}` : ""}${r.source.column !== undefined ? `:${r.source.column}` : ""}`;
      summaryRows.push(statCell("Source", loc));
    }

    const chainSteps = inspectedChain.chain.map((entry, idx) => {
      const m = entry.meta;
      const parts = [
        m.label,
        m.binding ? `binding=${m.binding}` : "",
        m.component ? `component=${m.component}` : "",
        m.surface ? `surface=${m.surface}` : "",
        m.view ? `view=${m.view}` : "",
        m.fragment ? `fragment=${m.fragment}` : "",
        m.relation ? `rel=${m.relation}` : "",
        m.cutId ? `cut=${m.cutId}` : "",
      ].filter(Boolean);
      return el("div", { class: "uvdt-chain-step uvdt-mono" }, [
        el("span", { class: "uvdt-dim" }, idx === 0 ? "Node" : "↑"),
        el("span", { class: "uvdt-ok" }, entry.tagName),
        parts.length > 0 && el("span", { class: "uvdt-muted" }, parts.join(" · ")),
      ]);
    });

    inspectorCardEl.replaceChildren(
      el("div", { class: "uvdt-insp", "data-uivm-dt-inspector": "true" }, [
        el("div", { class: "uvdt-top" }, [
          el("span", { class: "uvdt-name uvdt-mono" }, `Picked: ${inspectedChain.target}`),
          closeBtn,
        ]),
        summaryRows.length > 0 && el("div", { class: "uvdt-grid", style: "margin-top:6px;margin-bottom:4px" }, summaryRows),
        el("div", { class: "uvdt-chain" }, chainSteps),
      ]),
    );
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

  const pickerBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      title: "Pick DOM element to inspect UIVM binding attribution",
      "data-uivm-dt-picker": "true",
      "aria-pressed": "false",
      onClick: () => setPickerActive(!pickerActive),
    },
    "Pick",
  );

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
  const profileBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      title: "Start or stop explicit trace profiling session",
      "data-uivm-dt-profile": "true",
      onClick: () => {
        if (recorder.isProfiling()) recorder.stopProfiling();
        else recorder.startProfiling();
        renderProfilerBar();
      },
    },
    "Record",
  );
  const exportBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      title: "Export redacted TraceEvent v1 JSON",
      "data-uivm-dt-export": "true",
      onClick: () => {
        const exported = recorder.exportRedactedTrace();
        const json = safeJson(exported, 2);
        try {
          void navigator.clipboard?.writeText(json);
        } catch {
          /* ignore in headless environments */
        }
        exportBtn.textContent = "Exported";
        const t = setTimeout(() => {
          exportBtn.textContent = "Export";
        }, 1200);
        (t as { unref?: () => void }).unref?.();
      },
    },
    "Export",
  );
  const profilerBarEl = el("div", { class: "uvdt-prof-bar" }, [
    el("div", { class: "uvdt-row" }, [profileBtn, exportBtn]),
    profileSummaryEl,
  ]);

  function renderProfilerBar(): void {
    if (!open) return;
    const sum = recorder.getProfileSummary();
    profileBtn.textContent = sum.active ? "Stop" : "Record";
    profileBtn.className = sum.active ? "uvdt-btn rec" : "uvdt-btn";
    const bytesLabel = sum.bytes >= 1024 ? `${(sum.bytes / 1024).toFixed(1)}KB` : `${sum.bytes}B`;
    profileSummaryEl.textContent = `${sum.totalEvents} ev · ${sum.deltas} Δ · ${bytesLabel} · ${sum.rejects} rej`;
  }

  const themeBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      "data-uivm-devtools-theme": "true",
      onClick: () => setTheme(theme === "dark" ? "light" : "dark"),
    },
    "",
  );
  const syncThemeBtn = () => {
    themeBtn.textContent = theme === "dark" ? "Light" : "Dark";
    themeBtn.title = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  };
  syncThemeBtn();

  const wideBtn = el(
    "button",
    {
      type: "button",
      class: "uvdt-btn",
      title: "Toggle wide drawer",
      "data-uivm-devtools-wide": "true",
      onClick: () => {
        wide = !wide;
        panelEl.className = wide ? "uvdt-panel wide" : "uvdt-panel";
        wideBtn.textContent = wide ? "⤡" : "⤢";
        applyPosition(true);
      },
    },
    "⤢",
  );

  const hdrEl = el("div", { class: "uvdt-hdr", title: "Drag to move" }, [
    el("div", { class: "uvdt-row" }, [hdrDot, el("span", { class: "uvdt-brand" }, "UIVM"), hdrWm]),
    el("div", { class: "uvdt-row" }, [
      pickerBtn,
      themeBtn,
      el(
        "button",
        {
          type: "button",
          class: "uvdt-btn",
          "data-uivm-devtools-refresh": "true",
          onClick: () => syncSnapshot(true),
        },
        "Refresh",
      ),
      wideBtn,
      el(
        "button",
        {
          type: "button",
          class: "uvdt-btn",
          "data-uivm-devtools-close": "true",
          title: "Close (Esc)",
          onClick: () => setOpen(false),
        },
        "✕",
      ),
    ]),
  ]);
  attachDrag(hdrEl, false);

  const panelEl = el("div", { class: "uvdt-panel", "data-uivm-devtools-panel": "true" }, [
    hdrEl,
    tabsRow,
    profilerBarEl,
    inspectorCardEl,
    bodyEl,
  ]);

  const toggleExpanded = (key: string) => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    lastPaneFp = "";
    renderActivePane(true);
  };

  function setTheme(next: Theme): void {
    if (theme === next) return;
    theme = next;
    rootEl.setAttribute("data-theme", theme);
    syncThemeBtn();
    writeStorage(THEME_STORAGE_KEY, theme);
  }

  function renderPill(): void {
    const s = snapshot;
    const nextDot = dotClass(s);
    if (nextDot !== lastPillDot) {
      pillDot.className = nextDot;
      lastPillDot = nextDot;
    }
    const parts: string[] = [];
    if (s.status && !s.status.online) parts.push(`Offline (${s.status.queuedMutations}q)`);
    const derived = s.derivedViews?.length ?? 0;
    parts.push(derived > 0 ? `${s.activeCuts.length} cuts +${derived}` : `${s.activeCuts.length} cuts`);
    parts.push(`wm:${s.lastWatermark.toString()}`);
    if (s.pendingMutations.length > 0) parts.push(`${s.pendingMutations.length} pending`);
    const nextText = parts.join(" · ");
    if (nextText !== lastPillText) {
      pillSummary.textContent = nextText;
      lastPillText = nextText;
    }
  }

  function renderHeader(): void {
    hdrDot.className = dotClass(snapshot);
    hdrWm.textContent = `wm:${snapshot.lastWatermark.toString()}`;
  }

  function renderTabs(): void {
    const s = snapshot;
    const derived = s.derivedViews?.length ?? 0;
    tabCnts.cuts.textContent = derived > 0 ? `${s.activeCuts.length}+${derived}` : String(s.activeCuts.length);
    tabCnts.events.textContent = String(events.length);
    tabCnts.state.textContent =
      s.pendingMutations.length > 0
        ? `${s.pendingMutations.length} pending`
        : String(s.localTableDetails?.length ?? Object.keys(s.localTables).length);
    for (const k of ["cuts", "state", "events"] as const) {
      tabBtns[k].className = k === tab ? "uvdt-tab on" : "uvdt-tab";
    }
    cutsPane.style.display = tab === "cuts" ? "" : "none";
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
      append(frag, el("div", { class: "uvdt-sec" }, [el("span", undefined, `Views (${cuts.length})`), el("span", undefined, "Click to inspect")]));
      const list = el("div", { class: "uvdt-list" });
      for (const cut of cuts) {
        const cardKey = `cut:${cut.cutId}`;
        const isExp = expanded.has(cardKey);
        const paramPairs = formatParams(cut.params);
        const rowsLabel = `${cut.stats.visible} row${cut.stats.visible === 1 ? "" : "s"}`;
        const rightMeta = [
          placementLabel(cut.plan.placement),
          rowsLabel,
          cut.stats.nestedStreams > 0 ? `${cut.stats.nestedStreams} nested` : "",
        ]
          .filter(Boolean)
          .join(" · ");

        const samples = isExp ? cut.sampleRows : undefined;
        append(
          list,
          el("div", { class: "uvdt-card", "data-uivm-cut": cut.cutId }, [
            el("div", { class: "uvdt-ch", onClick: () => toggleExpanded(cardKey) }, [
              el("div", { class: "uvdt-top" }, [
                el("div", { class: "uvdt-row" }, [
                  el("span", { class: "uvdt-chev" }, isExp ? "▾" : "▸"),
                  el("span", { class: "uvdt-name" }, cut.view),
                ]),
                el("span", { class: "uvdt-sub-r uvdt-mono" }, rightMeta),
              ]),
              el("div", { class: "uvdt-sub uvdt-mono" }, [
                el("span", { class: "uvdt-dim" }, `root=${cut.plan.root}`),
                ...paramPairs.map(([k, v]) => el("span", undefined, [el("span", { class: "uvdt-dim" }, `${k}:`), v])),
              ]),
            ]),
            isExp &&
              el("div", { class: "uvdt-exp" }, [
                el("div", { class: "uvdt-grid" }, [
                  statCell("Server work", describeHalf(cut.plan.server)),
                  statCell("Client work", describeHalf(cut.plan.client)),
                  statCell("Cut / Watermark", `${cut.cutId} · wm:${cut.watermark.toString()}`),
                  statCell("Mirror / Nested", `${cut.stats.mirrorRows} mirror · ${cut.stats.nestedEntries} nested`),
                ]),
                samples && samples.length > 0
                  ? renderDataBlock(
                      `Rows (${samples.length}${cut.stats.visible > samples.length ? ` of ${cut.stats.visible}` : ""})`,
                      samples,
                    )
                  : el("div", { class: "uvdt-dim" }, "No rows currently match this view."),
              ]),
          ]),
        );
      }
      append(frag, list);
    }

    if (filteredDerived.length > 0) {
      append(
        frag,
        el("div", { class: "uvdt-sec" }, [
          el("span", undefined, `Derived (${filteredDerived.length})`),
          el("span", undefined, "Local · 0 server cuts"),
        ]),
      );
      const list = el("div", { class: "uvdt-list" });
      for (const d of filteredDerived) {
        const cardKey = `derived:${d.name}`;
        const isExp = expanded.has(cardKey);
        const kindLabel = d.kind === "value" ? "derived value" : "derived view";
        const rightMeta = [
          kindLabel,
          d.visible !== undefined ? `${d.visible} row${d.visible === 1 ? "" : "s"}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const sample = d.kind === "value" || isExp ? d.sample : undefined;

        append(
          list,
          el("div", { class: "uvdt-card", "data-uivm-derived": d.name }, [
            el("div", { class: "uvdt-ch", onClick: () => toggleExpanded(cardKey) }, [
              el("div", { class: "uvdt-top" }, [
                el("div", { class: "uvdt-row" }, [
                  el("span", { class: "uvdt-chev" }, isExp ? "▾" : "▸"),
                  el("span", { class: "uvdt-name" }, d.name),
                ]),
                el("span", { class: "uvdt-sub-r uvdt-mono" }, rightMeta),
              ]),
              el("div", { class: "uvdt-sub" }, [
                el("span", { class: "uvdt-dim" }, `from ${d.sources.join(", ") || "local"}`),
                d.kind === "value" &&
                  sample !== undefined &&
                  el("span", { class: "uvdt-mono" }, compactValue(sample, 48)),
              ]),
            ]),
            isExp &&
              el(
                "div",
                { class: "uvdt-exp" },
                sample !== undefined
                  ? renderDataBlock(d.kind === "value" ? "Current value" : "Derived rows", sample)
                  : el("div", { class: "uvdt-dim" }, "No sample available."),
              ),
          ]),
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
        el(
          "div",
          {
            class: "uvdt-status",
            "data-uivm-devtools-status": st.online ? "online" : "offline",
          },
          [
            el("div", { class: "uvdt-top" }, [
              el("div", { class: "uvdt-row" }, [
                el("span", { class: st.online ? "uvdt-dot" : "uvdt-dot off" }),
                el("span", { class: st.online ? "uvdt-name uvdt-ok" : "uvdt-name uvdt-warn" }, st.online ? "ONLINE" : "OFFLINE"),
              ]),
              el("span", { class: "uvdt-dim" }, st.online ? "Sync connected" : "Queueing writes locally"),
            ]),
            el("div", { class: "uvdt-sgrid" }, [
              statCell("Watermark", s.lastWatermark.toString()),
              statCell("Pending", String(st.pendingMutations)),
              statCell("Queued", String(st.queuedMutations)),
              statCell("Preloaded", String(s.preloadCount)),
            ]),
          ],
        ),
      );
    }

    append(frag, el("div", { class: "uvdt-sec" }, el("span", undefined, `Pending writes (${s.pendingMutations.length})`)));
    if (s.pendingMutations.length === 0) {
      append(frag, el("div", { class: "uvdt-dim", style: "margin-bottom:10px" }, "All writes synced."));
    } else {
      const list = el("div", { class: "uvdt-list" });
      for (const m of s.pendingMutations) {
        append(
          list,
          el(
            "div",
            { class: "uvdt-card" },
            el(
              "div",
              { class: "uvdt-ch" },
              el("div", { class: "uvdt-row uvdt-mono" }, [
                el("span", { class: "uvdt-warn" }, m.op),
                el("span", undefined, `#${m.clientSeq} ${m.table}:${m.key}`),
              ]),
            ),
          ),
        );
      }
      append(frag, list);
    }

    append(
      frag,
      el("div", { class: "uvdt-sec" }, [
        el("span", undefined, `Local state (${localList.length})`),
        el("span", undefined, "Click to inspect"),
      ]),
    );
    if (localList.length === 0) {
      append(frag, el("div", { class: "uvdt-empty" }, "No local tables configured."));
    } else {
      const list = el("div", { class: "uvdt-list" });
      for (const t of localList) {
        const cardKey = `local:${t.name}`;
        const isExp = expanded.has(cardKey);
        const samples = t.singleton || isExp ? t.sampleRows : undefined;
        const singletonObj =
          t.singleton &&
          samples?.[0] &&
          typeof samples[0] === "object" &&
          !Array.isArray(samples[0])
            ? (samples[0] as Record<string, unknown>)
            : undefined;
        const kvEntries = singletonObj ? Object.entries(singletonObj).slice(0, 6) : [];
        const traits = [
          t.ownership && t.ownership !== "owned" ? t.ownership : "",
          t.readiness && t.readiness !== "ready" ? t.readiness : "",
          t.singleton ? "singleton" : "",
          t.persist ? (typeof t.persist === "string" ? `persist:${t.persist}` : "persist") : "",
          t.broadcast ? "broadcast" : "",
        ]
          .filter(Boolean)
          .join(" · ");

        append(
          list,
          el("div", { class: "uvdt-card", "data-uivm-local-table": t.name }, [
            el("div", { class: "uvdt-ch", onClick: () => toggleExpanded(cardKey) }, [
              el("div", { class: "uvdt-top" }, [
                el("div", { class: "uvdt-row" }, [
                  el("span", { class: "uvdt-chev" }, isExp ? "▾" : "▸"),
                  el(
                    "span",
                    { class: "uvdt-name" },
                    t.name === "__uivm_route"
                      ? "Router params (__uivm_route)"
                      : [t.name, el("span", { class: "uvdt-dim uvdt-mono", style: "font-weight:400" }, `: ${t.rows} row(s)`)],
                  ),
                ]),
                traits && el("span", { class: "uvdt-sub-r uvdt-mono" }, traits),
              ]),
              kvEntries.length > 0 &&
                el(
                  "div",
                  { class: "uvdt-sub uvdt-mono" },
                  kvEntries.map(([k, v]) => el("span", undefined, [el("span", { class: "uvdt-dim" }, `${k}:`), " ", compactValue(v, 24)])),
                ),
            ]),
            isExp &&
              el(
                "div",
                { class: "uvdt-exp" },
                [
                  (t.sourceId || t.ownership || t.readiness) &&
                    el("div", { class: "uvdt-grid" }, [
                      statCell("Source ID", t.sourceId ?? t.name),
                      statCell("Ownership", t.ownership ?? "owned"),
                      statCell("Readiness", t.readiness ?? "ready"),
                      statCell("Execution", t.execution ?? "client"),
                    ]),
                  samples && samples.length > 0
                    ? renderDataBlock(
                        t.singleton ? "Current state" : `Rows (${samples.length})`,
                        t.singleton ? samples[0] : samples,
                      )
                    : el("div", { class: "uvdt-dim" }, "Empty table."),
                ],
              ),
          ]),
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
    return el(
      "div",
      { class: "uvdt-ev", "data-uivm-event": item.event.type, onClick: () => toggleExpanded(evKey) },
      [
        el("div", { class: "uvdt-ev-row" }, [
          el("span", { class: "uvdt-dim uvdt-mono" }, item.time),
          el("span", { class: `uvdt-ev-type uvdt-mono ${eventToneClass(item.event)}` }, item.event.type),
          el("span", { class: "uvdt-muted" }, summarizeEvent(item.event)),
        ]),
        isExp && el("div", { style: "margin-top:6px" }, renderDataBlock("Event payload", item.event)),
      ],
    );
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

  function renderActivePane(force = false): void {
    if (!open) return;
    if (tab === "events") {
      if (force) renderEventsList();
      return;
    }
    const fp = tabFingerprint(snapshot, tab, expanded);
    if (!force && fp === lastPaneFp) return;
    lastPaneFp = fp;
    if (tab === "cuts") renderViewsList();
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
    snapshot = client.inspect();
    if (open) {
      renderHeader();
      renderTabs();
      renderProfilerBar();
      renderActivePane(force);
    } else {
      renderPill();
    }
  }

  function setOpen(next: boolean): void {
    if (unmounted) return;
    open = next;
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
        snapshot = client.inspect();
        if (open) {
          renderHeader();
          renderTabs();
          renderProfilerBar();
          if (tab === "events") {
            prependEvents(batch);
          } else {
            renderActivePane(false);
          }
        } else {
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
      if (typeof window !== "undefined") {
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
