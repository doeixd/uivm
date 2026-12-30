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
import { isSsrEnv } from "./template-runtime.js";
import type { DomChild } from "./types.js";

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

const FOCUSABLE = "a[href],area[href],button,input:not([type=hidden]),select,textarea,iframe,object,embed,[contenteditable]:not([contenteditable=false]),[tabindex]:not([tabindex='-1'])";

const openStack: object[] = [];

const getFocusable = (c: HTMLElement): HTMLElement[] =>
  typeof c.querySelectorAll !== "function"
    ? []
    : Array.from(c.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => {
        if ((el as HTMLButtonElement).disabled || el.getAttribute("tabindex") === "-1" || el.closest?.("[hidden],[inert],[aria-hidden='true'],fieldset[disabled]")) return false;
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : el.style;
        return cs?.display !== "none" && cs?.visibility !== "hidden";
      });

export function createDialog(o: DialogOptions): Node {
  const cb = o.closeOnBackdrop !== false;
  return h.when(o.open, () => {
    const target = o.target ?? (typeof document !== "undefined" ? document.body : undefined);
    if (!target) return null;
    return h.portal(target, () => {
      const doc = !isSsrEnv() && typeof document !== "undefined" ? document : undefined;
      const prevFocus = doc?.activeElement as HTMLElement | null;
      let el: HTMLElement | undefined, down = true;
      const tree = h.div(
        {
          class: o.backdropClass,
          onPointerDown: cb ? (e) => { down = e.target === e.currentTarget; } : undefined,
          onClick: cb ? (e) => { const ok = down; down = true; if (ok && e.target === e.currentTarget) o.onClose(); } : undefined,
        },
        h.div(
          { role: "dialog", "aria-modal": "true", tabIndex: -1, class: o.dialogClass, "aria-label": o.ariaLabel, "aria-labelledby": o.ariaLabelledBy, ref: (n: HTMLElement) => { el = n; } },
          o.content(),
        ),
      );
      if (doc) {
        const entry = {}, kt = typeof window !== "undefined" ? window : doc;
        openStack.push(entry);
        const onKey = (ev: KeyboardEvent): void => {
          if (ev.isComposing || ev.defaultPrevented || openStack[openStack.length - 1] !== entry) return;
          if (ev.key === "Escape") return void (o.closeOnEscape !== false && (ev.preventDefault(), ev.stopPropagation(), o.onClose()));
          if (ev.key === "Tab" && o.trapFocus !== false && el) {
            const list = getFocusable(el), first = list[0], act = doc.activeElement as HTMLElement | null;
            if (!first) return (ev.preventDefault(), el.focus?.());
            if (!act || !el.contains(act) || (ev.shiftKey ? act === first || act === el : act === list[list.length - 1])) {
              ev.preventDefault();
              (ev.shiftKey ? list[list.length - 1]! : first).focus?.();
            }
          }
        };
        kt.addEventListener("keydown", onKey as EventListener);
        let alive = true;
        queueMicrotask(() => { if (alive && el) { const c = o.initialFocus?.(); (c?.focus ? c : getFocusable(el)[0] ?? el).focus?.(); } });
        onCleanup(() => {
          alive = false;
          const idx = openStack.indexOf(entry), wasTop = idx >= 0 && idx === openStack.length - 1;
          if (idx >= 0) openStack.splice(idx, 1);
          try { kt.removeEventListener("keydown", onKey as EventListener); } catch {}
          if (wasTop && prevFocus?.focus && prevFocus.isConnected !== false) try { prevFocus.focus(); } catch {}
        });
      }
      return tree;
    });
  });
}
