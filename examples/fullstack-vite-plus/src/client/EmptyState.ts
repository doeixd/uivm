import { h, type DomChild } from "@doeixd/uivm/dom";

export interface EmptyStateOptions {
  readonly icon: DomChild;
  readonly title: string;
  readonly description: string;
  readonly action?: DomChild;
  readonly compact?: boolean;
  readonly inList?: boolean;
  readonly testId?: string;
}

/** Minimal Linear/Vercel-inspired empty state card with icon badge, copy & optional CTA. */
export function EmptyState(opts: EmptyStateOptions): HTMLElement {
  return h.div(
    [
      h.Class({
        "empty-state": true,
        "empty-state-compact": Boolean(opts.compact),
        "empty-state-in-list": Boolean(opts.inList),
      }),
      ...(opts.testId ? [h.Attr("data-empty-state", opts.testId)] : []),
    ],
    [
      h.div([h.Class("empty-state-icon")], [opts.icon]),
      h.div([h.Class("empty-state-title")], [opts.title]),
      h.p([h.Class("empty-state-desc")], [opts.description]),
      opts.action ? h.div([h.Class("empty-state-actions")], [opts.action]) : null,
    ],
  );
}
