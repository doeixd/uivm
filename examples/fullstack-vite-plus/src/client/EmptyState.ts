import { defineComponent, type DomChild, type Html } from "@doeixd/uivm/dom";

export interface EmptyStateOptions {
  readonly icon: DomChild;
  readonly title: DomChild;
  readonly description: DomChild;
  readonly action?: DomChild;
  readonly compact?: boolean;
  readonly inList?: boolean;
  readonly testId?: string;
}

/**
 * Minimal Linear/Vercel-inspired empty state card built with `defineComponent`
 * for lexical builder injection (DOM, SSR, or DevTools-traced rendering).
 */
export const EmptyState = defineComponent<EmptyStateOptions, Html, HTMLDivElement>(
  "EmptyState",
  (h, opts) =>
    h.div(
      {
        class: {
          "empty-state": true,
          "empty-state-compact": Boolean(opts.compact),
          "empty-state-in-list": Boolean(opts.inList),
        },
        ...(opts.testId ? { "data-empty-state": opts.testId } : {}),
      },
      h.div({ class: "empty-state-icon" }, opts.icon),
      h.div({ class: "empty-state-title" }, opts.title),
      h.p({ class: "empty-state-desc" }, opts.description),
      opts.action ? h.div({ class: "empty-state-actions" }, opts.action) : null,
    ),
);
