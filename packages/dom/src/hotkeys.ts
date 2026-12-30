import { getOwner, onCleanup } from "solid-js";

export type HotkeyHandler = (event: KeyboardEvent) => void;

export interface HotkeyBinding {
  readonly handler: HotkeyHandler;
  readonly allowInInputs?: boolean;
  readonly preventDefault?: boolean;
  readonly allowRepeat?: boolean;
  readonly repeatIntervalMs?: number;
}

export type HotkeyMap = Readonly<Record<string, HotkeyHandler | HotkeyBinding | undefined>>;

export interface BindHotkeysOptions {
  readonly target?: EventTarget;
  readonly allowInInputs?: boolean;
  readonly preventDefault?: boolean;
  readonly allowRepeat?: boolean;
  readonly repeatIntervalMs?: number;
  readonly chordTimeoutMs?: number;
  readonly onChordChange?: (prefix: string | null) => void;
  readonly enabled?: () => boolean;
}

type Combo = readonly [key: string, flags: number];

interface Entry {
  h: HotkeyHandler;
  in: boolean;
  pd: boolean;
  rep: boolean;
  ms: number;
  at: number;
}

const SSR_FLAG = Symbol.for("uivm.ssr.active");
let activeHotkeyGate: (() => boolean) | undefined;

/** Runs `fn` with an active-surface gate so offscreen staged surfaces never intercept global hotkeys. */
export function withHotkeysGate<T>(isActive: () => boolean, fn: () => T): T {
  const prev = activeHotkeyGate;
  activeHotkeyGate = prev ? () => prev() && isActive() : isActive;
  try {
    return fn();
  } finally {
    activeHotkeyGate = prev;
  }
}

function parseCombo(raw: string): Combo {
  const tok = raw.trim();
  const parts = tok === "+" ? ["+"] : tok.endsWith("++") ? [...tok.slice(0, -2).split("+"), "+"] : tok.split("+");
  const rk = parts.pop() ?? "";
  let f = /^[A-Z]$/.test(rk) ? 16 : 0;
  for (const p of parts) {
    const m = p.toLowerCase();
    f |=
      m === "mod" ? 1
      : m === "ctrl" || m === "control" ? 2
      : m === "meta" || m === "cmd" || m === "command" ? 4
      : m === "alt" || m === "option" ? 8
      : m === "shift" ? 16
      : 0;
  }
  const lo = rk.toLowerCase();
  const key = lo === "esc" ? "escape" : lo === "space" ? " " : lo;
  if (!(f & 16) && !(/^[a-z]$/.test(key) || key.length > 1 || key === " ")) f |= 32;
  return [key, f];
}

function matchCombo([key, f]: Combo, e: KeyboardEvent): boolean {
  const raw = e.key ?? "";
  if (raw.toLowerCase() !== key || e.altKey !== !!(f & 8)) return false;
  if (f & 1 ? !e.metaKey && !e.ctrlKey : e.ctrlKey !== !!(f & 2) || e.metaKey !== !!(f & 4)) return false;
  return !!(f & 32) || (e.shiftKey || /^[A-Z]$/.test(raw)) === !!(f & 16);
}

function isInputEl(t: EventTarget | null): boolean {
  if (!t || typeof t !== "object") return false;
  const el = t as { tagName?: string; isContentEditable?: boolean; getAttribute?: (n: string) => string | null };
  if (/^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName ?? "") || el.isContentEditable) return true;
  const ce = el.getAttribute?.("contenteditable");
  return ce === "" || ce === "true" || ce === "plaintext-only";
}

export function bindHotkeys(bindings: HotkeyMap, options: BindHotkeysOptions = {}): () => void {
  if ((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG] || (typeof window === "undefined" && !options.target)) {
    return () => {};
  }
  const target = options.target ?? window;
  const gate = activeHotkeyGate;
  const timeout = options.chordTimeoutMs ?? 850;
  const singles: Array<readonly [Combo, Entry]> = [];
  const chords: Array<readonly [string, Combo, Combo, Entry]> = [];

  for (const [pat, raw] of Object.entries(bindings)) {
    if (!raw) continue;
    const c = typeof raw === "function" ? { handler: raw } : raw;
    const ms = c.repeatIntervalMs ?? options.repeatIntervalMs ?? 0;
    const entry: Entry = {
      h: c.handler,
      in: c.allowInInputs ?? options.allowInInputs ?? false,
      pd: c.preventDefault ?? options.preventDefault ?? true,
      rep: c.allowRepeat ?? options.allowRepeat ?? ms > 0,
      ms,
      at: -Infinity,
    };
    const t = pat.trim().split(/\s+/).filter(Boolean);
    if (t.length === 1) singles.push([parseCombo(t[0]!), entry]);
    else if (t.length === 2) chords.push([t[0]!, parseCombo(t[0]!), parseCombo(t[1]!), entry]);
  }

  let pending: typeof chords | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clearChord = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending) {
      pending = null;
      options.onChordChange?.(null);
    }
  };

  const invoke = (en: Entry, e: KeyboardEvent) => {
    if (e.repeat) {
      if (!en.rep) return;
      if (en.ms > 0 && Date.now() - en.at < en.ms) {
        if (en.pd) e.preventDefault();
        return;
      }
    }
    if (en.pd) e.preventDefault();
    en.at = Date.now();
    en.h(e);
  };

  const onKeyDown = (event: Event) => {
    const e = event as KeyboardEvent;
    if ((gate && !gate()) || (options.enabled && !options.enabled())) return clearChord();
    if (/^(Shift|Control|Meta|Alt)$/.test(e.key)) return;
    const inInput =
      isInputEl(e.target) ||
      (typeof document !== "undefined" &&
        (e.target === window || e.target === document || e.target === document.body) &&
        isInputEl(document.activeElement));

    if (pending) {
      const list = pending;
      clearChord();
      for (const [, , second, en] of list) {
        if ((!inInput || en.in) && matchCombo(second, e)) return invoke(en, e);
      }
    }
    if (!e.repeat && chords.length) {
      const matched = chords.filter(([, first, , en]) => (!inInput || en.in) && matchCombo(first, e));
      if (matched.length) {
        if (matched.some(([, , , en]) => en.pd)) e.preventDefault();
        pending = matched;
        options.onChordChange?.(matched[0]![0]);
        timer = setTimeout(clearChord, timeout);
        return;
      }
    }
    for (const [combo, en] of singles) {
      if ((!inInput || en.in) && matchCombo(combo, e)) return invoke(en, e);
    }
  };

  target.addEventListener("keydown", onKeyDown);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    target.removeEventListener("keydown", onKeyDown);
    clearChord();
  };
  if (getOwner()) onCleanup(dispose);
  return dispose;
}
