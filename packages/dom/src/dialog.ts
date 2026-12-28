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

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "object",
  "embed",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

interface OpenDialogEntry {
  readonly closeOnEscape: boolean;
  readonly onClose: () => void;
}

const openDialogStack: OpenDialogEntry[] = [];

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  if (typeof container.querySelectorAll !== "function") return [];
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
  return candidates.filter((el) => {
    if ((el as HTMLButtonElement).disabled) return false;
    if (el.hasAttribute("hidden")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.getAttribute("tabindex") === "-1") return false;
    if (el.style?.display === "none" || el.style?.visibility === "hidden") return false;
    return true;
  });
}

/**
 * Renders an accessible modal dialog into a portal when `options.open()` is truthy.
 */
export function createDialog(options: DialogOptions): Node {
  const closeOnBackdrop = options.closeOnBackdrop !== false;
  const closeOnEscape = options.closeOnEscape !== false;
  const trapFocus = options.trapFocus !== false;

  return h.when(options.open, () => {
    const target =
      options.target ?? (typeof document !== "undefined" ? document.body : undefined);
    if (!target) return null;

    return h.portal(target, () => {
      const isSsr = Boolean((globalThis as Record<PropertyKey, unknown>)[SSR_FLAG]);
      const doc = !isSsr && typeof document !== "undefined" ? document : undefined;
      const previousFocus =
        doc && "activeElement" in doc
          ? ((doc.activeElement as HTMLElement | null) ?? null)
          : null;

      let dialogEl: HTMLElement | undefined;

      const backdropAttrs: AttrsInput[] = [
        options.backdropClass ? h.Class(options.backdropClass) : false,
        closeOnBackdrop
          ? h.OnClick((event) => {
              if (event.target === event.currentTarget) {
                options.onClose();
              }
            })
          : false,
      ];

      const dialogAttrs: AttrsInput[] = [
        h.Role("dialog"),
        h.Attr("aria-modal", "true"),
        h.Tabindex(-1),
        options.dialogClass ? h.Class(options.dialogClass) : false,
        options.ariaLabel ? h.Attr("aria-label", options.ariaLabel) : false,
        options.ariaLabelledBy ? h.Attr("aria-labelledby", options.ariaLabelledBy) : false,
        h.Ref<HTMLElement>((el) => {
          dialogEl = el;
        }),
      ];

      const tree = h.div(backdropAttrs, [h.div(dialogAttrs, [options.content()])]);

      if (!isSsr && doc) {
        const entry: OpenDialogEntry = {
          closeOnEscape,
          onClose: options.onClose,
        };
        openDialogStack.push(entry);

        const handleKeyDown = (event: KeyboardEvent): void => {
          const top = openDialogStack[openDialogStack.length - 1];
          if (top !== entry) return;

          if (event.key === "Escape") {
            if (closeOnEscape) {
              event.preventDefault();
              event.stopPropagation();
              options.onClose();
            }
            return;
          }

          if (event.key === "Tab" && trapFocus && dialogEl) {
            const focusables = getFocusableElements(dialogEl);
            if (focusables.length === 0) {
              event.preventDefault();
              dialogEl.focus?.();
              return;
            }
            const first = focusables[0]!;
            const last = focusables[focusables.length - 1]!;
            const active = doc.activeElement as HTMLElement | null;

            if (!active || !dialogEl.contains(active)) {
              event.preventDefault();
              (event.shiftKey ? last : first).focus?.();
              return;
            }

            if (event.shiftKey) {
              if (active === first || active === dialogEl) {
                event.preventDefault();
                last.focus?.();
              }
            } else if (active === last) {
              event.preventDefault();
              first.focus?.();
            }
          }
        };

        const keyTarget = typeof window !== "undefined" ? window : doc;
        keyTarget.addEventListener("keydown", handleKeyDown as EventListener, true);

        let alive = true;
        queueMicrotask(() => {
          if (!alive || !dialogEl) return;
          const customTarget = options.initialFocus?.();
          if (customTarget && typeof customTarget.focus === "function") {
            customTarget.focus();
            return;
          }
          const focusables = getFocusableElements(dialogEl);
          if (focusables.length > 0) {
            focusables[0]!.focus?.();
          } else {
            dialogEl.focus?.();
          }
        });

        onCleanup(() => {
          alive = false;
          const idx = openDialogStack.indexOf(entry);
          if (idx !== -1) openDialogStack.splice(idx, 1);
          try {
            keyTarget.removeEventListener("keydown", handleKeyDown as EventListener, true);
          } catch {
            /* ignore */
          }
          if (
            previousFocus &&
            typeof previousFocus.focus === "function" &&
            previousFocus.isConnected !== false
          ) {
            try {
              previousFocus.focus();
            } catch {
              /* ignore */
            }
          }
        });
      }

      return tree;
    });
  });
}
