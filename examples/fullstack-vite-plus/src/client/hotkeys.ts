/**
 * App-level keyboard & 2-key Vim chord helper for the Pulse example.
 * Kept in application code (not core `@doeixd/uivm`) while driving local
 * `@doeixd/uivm` singleton tables cleanly.
 */
import { getOwner, onCleanup, type Accessor } from "solid-js";

export interface HotkeyBindingOptions {
  readonly handler: (event: KeyboardEvent) => void;
  readonly allowInInputs?: boolean;
  readonly preventDefault?: boolean;
  /** Allow holding the key down (`event.repeat === true`). Defaults to `false`. */
  readonly allowRepeat?: boolean;
  /** Optional minimum interval in ms between repeated firings when held down. */
  readonly repeatIntervalMs?: number;
}

export type HotkeyBinding = ((event: KeyboardEvent) => void) | HotkeyBindingOptions;

export interface BindHotkeysOptions {
  readonly target?: EventTarget;
  readonly chordTimeoutMs?: number;
  readonly enabled?: Accessor<boolean>;
  readonly onChordChange?: (prefix: string | null) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (k: string) => string | null;
  };
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(el.isContentEditable || el.getAttribute?.("contenteditable") === "true");
}

function normalizeCombo(raw: string): string {
  const parts = raw.trim().toLowerCase().split("+").filter(Boolean);
  if (parts.length === 1) return parts[0]!;
  return [...parts.slice(0, -1).sort(), parts[parts.length - 1]!].join("+");
}

function eventToCombo(event: KeyboardEvent): string {
  const rawKey = event.key;
  const key = rawKey === " " ? "space" : rawKey.toLowerCase();
  const mods: string[] = [];
  if (event.metaKey || event.ctrlKey) mods.push("mod");
  if (event.altKey) mods.push("alt");
  const isSingleAlpha = rawKey.length === 1 && /^[a-z]$/i.test(rawKey);
  if (event.shiftKey && (isSingleAlpha || rawKey.length > 1)) mods.push("shift");
  mods.sort();
  return mods.length > 0 ? `${mods.join("+")}+${key}` : key;
}

const globalLastFiredAt = new Map<string, number>();

export function bindHotkeys(
  bindings: Readonly<Record<string, HotkeyBinding>>,
  options: BindHotkeysOptions = {},
): () => void {
  const target: EventTarget | undefined =
    options.target ?? (typeof window !== "undefined" ? window : undefined);
  if (!target) return () => {};

  const chordTimeoutMs = Math.max(150, options.chordTimeoutMs ?? 850);
  const singleMap = new Map<string, HotkeyBindingOptions>();
  const chordMap = new Map<string, HotkeyBindingOptions>();
  const chordPrefixes = new Set<string>();

  const toOpts = (b: HotkeyBinding): HotkeyBindingOptions =>
    typeof b === "function" ? { handler: b } : b;

  for (const [spec, binding] of Object.entries(bindings)) {
    const opts = toOpts(binding);
    const trimmed = spec.trim();
    if (trimmed.includes(" ")) {
      const [first, second] = trimmed.split(/\s+/);
      if (first && second) {
        const p1 = normalizeCombo(first);
        const p2 = normalizeCombo(second);
        chordPrefixes.add(p1);
        chordMap.set(`${p1} ${p2}`, opts);
      }
    } else if (trimmed.length === 1 && trimmed >= "A" && trimmed <= "Z") {
      singleMap.set(`shift+${trimmed.toLowerCase()}`, opts);
    } else {
      singleMap.set(normalizeCombo(trimmed), opts);
    }
  }

  let pendingPrefix: string | null = null;
  let chordTimer: ReturnType<typeof setTimeout> | undefined;

  const clearChord = () => {
    if (chordTimer !== undefined) {
      clearTimeout(chordTimer);
      chordTimer = undefined;
    }
    if (pendingPrefix !== null) {
      pendingPrefix = null;
      options.onChordChange?.(null);
    }
  };

  const listener = (rawEvent: Event) => {
    const event = rawEvent as KeyboardEvent;
    if (event.defaultPrevented || event.isComposing) return;
    if (options.enabled && !options.enabled()) return;

    const editable = isEditableTarget(event.target);
    const combo = eventToCombo(event);
    const exact = event.key === " " ? "space" : event.key;

    if (pendingPrefix !== null) {
      const match = chordMap.get(`${pendingPrefix} ${combo}`);
      clearChord();
      if (match && (!editable || match.allowInInputs)) {
        if (match.preventDefault !== false) event.preventDefault();
        match.handler(event);
        return;
      }
    }

    if (!editable && chordPrefixes.has(combo)) {
      event.preventDefault();
      pendingPrefix = combo;
      options.onChordChange?.(combo);
      chordTimer = setTimeout(() => clearChord(), chordTimeoutMs);
      return;
    }

    const match =
      singleMap.get(combo) ??
      (exact !== combo ? singleMap.get(exact.toLowerCase()) : undefined);
    if (!match || (editable && !match.allowInInputs)) return;
    if (event.repeat) {
      if (!match.allowRepeat) return;
      if (match.repeatIntervalMs && match.repeatIntervalMs > 0) {
        const now = Date.now();
        const prev = globalLastFiredAt.get(combo) ?? 0;
        if (now - prev < match.repeatIntervalMs) {
          if (match.preventDefault !== false) event.preventDefault();
          return;
        }
        globalLastFiredAt.set(combo, now);
      }
    } else {
      globalLastFiredAt.set(combo, Date.now());
    }
    if (match.preventDefault !== false) event.preventDefault();
    match.handler(event);
  };

  target.addEventListener("keydown", listener);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearChord();
    target.removeEventListener("keydown", listener);
  };

  if (getOwner()) onCleanup(dispose);
  return dispose;
}
