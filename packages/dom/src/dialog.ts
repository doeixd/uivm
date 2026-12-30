/**
 * Accessible modal dialog primitive (`h.dialog` / `createDialog`) for `@doeixd/uivm/dom`.
 *
 * Built on `h.when` + `h.portal` with:
 * - `role="dialog"` and `aria-modal="true"`
 * - LIFO open dialog stack so pressing `Escape` only closes the topmost dialog
 * - Backdrop click dismissal (`closeOnBackdrop`, default `true`)
 * - `Tab` / `Shift+Tab` focus trapping inside focusable descendants (`trapFocus`, default `true`)
 * - Auto-focus of `initialFocus?.()`, first focusable descendant, or dialog container (`tabindex="-1"`)
 * - Focus restoration to previous `document.activeElement` on close/unmount
 * - Safe during Node SSR (renders nothing when `open()` is false; never touches `window`/`activeElement` when absent)
 */
import { h, onCleanup } from "./index.js";
import type { AttrsInput, DomChild } from "./types.js";

export interface DialogOptions {
  readonly open: () => boolean;
  readonly onClose: () => void;
  readonly target?: Element | string;
  readonly initialFocus?: () => HTMLElement | null | undefined;
  readonly backdropClass?: string;
  readonly dialogClass?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly closeOnBackdrop?: boolean;
  readonly closeOnEscape?: boolean;
  readonly trapFocus?: boolean;
  readonly content: () => DomChild;
}

const SSR_FLAG = Symbol.for("uivm.ssr.active");
const FOCUSABLE = "a[href],area[href],button:not([disabled]),input:not([disabled]):not([type='hidden']),select:not([disabled]),textarea:not([disabled]),iframe,object,embed,[contenteditable]:not([contenteditable='false']),[tabindex]:not([tabindex='-1'])";

interface OpenDialogEntry { readonly closeOnEscape: boolean; readonly onClose: () => void; }
const openStack: OpenDialogEntry[] = [];

const getFocusable = (c: HTMLElement): HTMLElement[] =>
  typeof c.querySelectorAll !== "function"
    ? []
    : Array.from(c.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => !(el as HTMLButtonElement).disabled && !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true" && el.getAttribute("tabindex") !== "-1" && el.style?.display !== "none" && el.style?.visibility !== "hidden",
      );

export function createDialog(options: DialogOptions): Node {
  const closeBackdrop = options.closeOnBackdrop !== false;
  const closeEsc = options.closeOnEscape !== false;
  const trap = options.trapFocus !== false;

  return h.when(options.open, () => {
    const target = options.target ?? (typeof document !== "undefined" ? document.body : undefined);
    if (!target) return null;

    return h.portal(target, () => {
      const isSsr = Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]);
      const doc = !isSsr && typeof document !== "undefined" ? document : undefined;
      const prevFocus = doc && "activeElement" in doc ? (doc.activeElement as HTMLElement | null) ?? null : null;
      let dialogEl: HTMLElement | undefined;

      const tree = h.div(
        {
          class: options.backdropClass,
          onClick: closeBackdrop ? (e) => { if (e.target === e.currentTarget) options.onClose(); } : undefined,
        },
        h.div(
          {
            role: "dialog",
            "aria-modal": "true",
            tabIndex: -1,
            class: options.dialogClass,
            "aria-label": options.ariaLabel,
            "aria-labelledby": options.ariaLabelledBy,
            ref: (el: HTMLElement) => { dialogEl = el; },
          },
          options.content(),
        ),
      );

      if (!isSsr && doc) {
        const entry: OpenDialogEntry = { closeOnEscape: closeEsc, onClose: options.onClose };
        openStack.push(entry);
        const onKey = (ev: KeyboardEvent): void => {
          if (openStack[openStack.length - 1] !== entry) return;
          if (ev.key === "Escape") {
            if (closeEsc) (ev.preventDefault(), ev.stopPropagation(), options.onClose());
            return;
          }
          if (ev.key === "Tab" && trap && dialogEl) {
            const list = getFocusable(dialogEl);
            if (!list.length) return (ev.preventDefault(), dialogEl.focus?.());
            const first = list[0]!;
            const last = list[list.length - 1]!;
            const act = doc.activeElement as HTMLElement | null;
            if (!act || !dialogEl.contains(act)) return (ev.preventDefault(), (ev.shiftKey ? last : first).focus?.());
            if (ev.shiftKey ? act === first || act === dialogEl : act === last) {
              ev.preventDefault();
              (ev.shiftKey ? last : first).focus?.();
            }
          }
        };
        const kt = typeof window !== "undefined" ? window : doc;
        kt.addEventListener("keydown", onKey as EventListener, true);
        let alive = true;
        queueMicrotask(() => {
          if (!alive || !dialogEl) return;
          const custom = options.initialFocus?.();
          if (custom && typeof custom.focus === "function") return custom.focus();
          (getFocusable(dialogEl)[0] ?? dialogEl).focus?.();
        });
        onCleanup(() => {
          alive = false;
          const idx = openStack.indexOf(entry);
          if (idx >= 0) openStack.splice(idx, 1);
          try { kt.removeEventListener("keydown", onKey as EventListener, true); } catch {}
          if (prevFocus && typeof prevFocus.focus === "function" && prevFocus.isConnected !== false) {
            try { prevFocus.focus(); } catch {}
          }
        });
      }
      return tree;
    });
  });
}
