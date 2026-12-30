import { h, type AttrDescriptor } from "@doeixd/uivm/dom";

function svgBase(
  size: number,
  extra?: ReadonlyArray<AttrDescriptor | false | undefined>,
) {
  return [
    h.Attr("viewBox", "0 0 16 16"),
    h.Attr("width", size),
    h.Attr("height", size),
    h.Attr("fill", "none"),
    h.Attr("stroke", "currentColor"),
    h.Attr("stroke-width", "1.5"),
    h.Attr("stroke-linecap", "round"),
    h.Attr("stroke-linejoin", "round"),
    h.Attr("aria-hidden", "true"),
    h.Class("icon"),
    ...(extra ?? []),
  ];
}

/** Minimal geometric pulse / bolt brand glyph */
export function PulseMarkIcon(size = 14) {
  return h.svg(svgBase(size, [h.Attr("stroke-width", "1.6")]), [
    h.path([h.Attr("d", "M1.75 8.5h2.75l1.75-4.5 2.5 8 1.75-3.5h3.75")]),
  ]);
}

/** 2x2 rounded overview grid icon */
export function OverviewGridIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.rect([h.Attr("x", "2"), h.Attr("y", "2"), h.Attr("width", "4.75"), h.Attr("height", "4.75"), h.Attr("rx", "1.25")]),
    h.rect([h.Attr("x", "9.25"), h.Attr("y", "2"), h.Attr("width", "4.75"), h.Attr("height", "4.75"), h.Attr("rx", "1.25")]),
    h.rect([h.Attr("x", "2"), h.Attr("y", "9.25"), h.Attr("width", "4.75"), h.Attr("height", "4.75"), h.Attr("rx", "1.25")]),
    h.rect([h.Attr("x", "9.25"), h.Attr("y", "9.25"), h.Attr("width", "4.75"), h.Attr("height", "4.75"), h.Attr("rx", "1.25")]),
  ]);
}

/** Inbox / issues tray icon */
export function IssuesIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.rect([h.Attr("x", "2"), h.Attr("y", "2.5"), h.Attr("width", "12"), h.Attr("height", "11"), h.Attr("rx", "2")]),
    h.path([h.Attr("d", "M2 9.5h3.25l1.25 1.75h3l1.25-1.75H14")]),
  ]);
}

/** Minimal horizontal sliders icon for Settings */
export function SettingsIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.line([h.Attr("x1", "2"), h.Attr("y1", "4.5"), h.Attr("x2", "14"), h.Attr("y2", "4.5")]),
    h.circle([h.Attr("cx", "6"), h.Attr("cy", "4.5"), h.Attr("r", "1.5"), h.Attr("fill", "var(--bg-canvas)")]),
    h.line([h.Attr("x1", "2"), h.Attr("y1", "11.5"), h.Attr("x2", "14"), h.Attr("y2", "11.5")]),
    h.circle([h.Attr("cx", "10.5"), h.Attr("cy", "11.5"), h.Attr("r", "1.5"), h.Attr("fill", "var(--bg-canvas)")]),
  ]);
}

/** Search magnifier icon */
export function CommandKeyIcon() {
  return h.svg(svgBase(12), [
    h.path([h.Attr("d", "M5.5 5.5H3.5a2 2 0 1 1 2-2v9a2 2 0 1 1-2-2h9a2 2 0 1 1-2 2v-9a2 2 0 1 1 2 2Z")]),
  ]);
}

export function SearchIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.circle([h.Attr("cx", "7"), h.Attr("cy", "7"), h.Attr("r", "4.5")]),
    h.path([h.Attr("d", "M10.5 10.5L13.75 13.75")]),
  ]);
}

/** Minimal plus icon */
export function PlusIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M8 3.25v9.5M3.25 8h9.5")]),
  ]);
}

/** Back chevron icon */
export function ChevronLeftIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M9.75 3.5L5.25 8l4.5 4.5")]),
  ]);
}

/** Subtle forward arrow-up-right cue for project cards */
export function ArrowUpRightIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M4.75 11.25L11.25 4.75")]),
    h.path([h.Attr("d", "M5.5 4.75h5.75v5.75")]),
  ]);
}

/** Minimal comment speech bubble icon */
export function CommentIcon(size = 13) {
  return h.svg(svgBase(size, [h.Attr("stroke-width", "1.45")]), [
    h.path([
      h.Attr(
        "d",
        "M3.5 3.25h9A1.5 1.5 0 0 1 14 4.75v5a1.5 1.5 0 0 1-1.5 1.5H7.25L4.25 13.5v-2.25H3.5A1.5 1.5 0 0 1 2 9.75v-5a1.5 1.5 0 0 1 1.5-1.5Z",
      ),
    ]),
  ]);
}

/** Reactive star icon for pinning issues (replaces misaligned Unicode stars) */
export function StarIcon(filled: () => boolean, size = 14) {
  return h.svg(
    [
      h.Attr("viewBox", "0 0 16 16"),
      h.Attr("width", size),
      h.Attr("height", size),
      h.Attr("fill", () => (filled() ? "currentColor" : "none")),
      h.Attr("stroke", "currentColor"),
      h.Attr("stroke-width", "1.45"),
      h.Attr("stroke-linecap", "round"),
      h.Attr("stroke-linejoin", "round"),
      h.Attr("aria-hidden", "true"),
      h.Class(() => `icon star-icon${filled() ? " filled" : ""}`),
    ],
    [
      h.path([
        h.Attr(
          "d",
          "M8 2.25l1.72 3.49 3.85.56-2.79 2.72.66 3.83L8 11.04l-3.44 1.81.66-3.83-2.79-2.72 3.85-.56L8 2.25Z",
        ),
      ]),
    ],
  );
}

/** Minimal X close icon */
export function CloseIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M4 4l8 8M12 4l-8 8")]),
  ]);
}

/** Minimal 3-bar hamburger menu icon for mobile drawer */
export function MenuIcon(size = 16) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M2.5 4.25h11M2.5 8h11M2.5 11.75h11")]),
  ]);
}

/** Minimal trash / delete icon */
export function TrashIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M3 4.5h10")]),
    h.path([h.Attr("d", "M6 4.5V3.25A1 1 0 0 1 7 2.25h2a1 1 0 0 1 1 1V4.5")]),
    h.path([h.Attr("d", "M4.25 4.5l.6 8.25a1 1 0 0 0 1 .95h4.3a1 1 0 0 0 1-.95l.6-8.25")]),
  ]);
}

/** Minimal shield alert icon for RBAC error banners */
export function ShieldAlertIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M8 2L3 4.25v3.5c0 3.1 2.15 5.45 5 6.25 2.85-.8 5-3.15 5-6.25v-3.5L8 2Z")]),
    h.path([h.Attr("d", "M8 5.75v2.75")]),
    h.circle([h.Attr("cx", "8"), h.Attr("cy", "10.75"), h.Attr("r", "0.5"), h.Attr("fill", "currentColor"), h.Attr("stroke", "none")]),
  ]);
}

/** Sun icon for Light mode */
export function SunIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.circle([h.Attr("cx", "8"), h.Attr("cy", "8"), h.Attr("r", "2.75")]),
    h.path([h.Attr("d", "M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06")]),
  ]);
}

/** Moon icon for Dark mode */
export function MoonIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M12.75 9.75A5.25 5.25 0 0 1 6.25 3.25a5.25 5.25 0 1 0 6.5 6.5Z")]),
  ]);
}

/** Command glyph for Cmd+K palette */
export function CommandIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M5.5 5.5v5a1.5 1.5 0 1 1-1.5-1.5h8a1.5 1.5 0 1 1-1.5 1.5v-5a1.5 1.5 0 1 1 1.5 1.5H4a1.5 1.5 0 1 1 1.5-1.5Z")]),
  ]);
}

/** Keyboard icon for shortcuts cheat-sheet */
export function KeyboardIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.rect([h.Attr("x", "1.75"), h.Attr("y", "3.5"), h.Attr("width", "12.5"), h.Attr("height", "9"), h.Attr("rx", "1.75")]),
    h.path([h.Attr("d", "M4.5 6.5h.5M7.5 6.5h1M11 6.5h.5M4.5 9.5h7")]),
  ]);
}

/** Check circle for success toasts */
export function CheckCircleIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.circle([h.Attr("cx", "8"), h.Attr("cy", "8"), h.Attr("r", "5.75")]),
    h.path([h.Attr("d", "M5.5 8.15l1.6 1.6 3.4-3.5")]),
  ]);
}

/** Alert circle for validation & error banners */
export function AlertCircleIcon(size = 14) {
  return h.svg(svgBase(size), [
    h.circle([h.Attr("cx", "8"), h.Attr("cy", "8"), h.Attr("r", "5.75")]),
    h.path([h.Attr("d", "M8 5.25v3")]),
    h.circle([h.Attr("cx", "8"), h.Attr("cy", "10.75"), h.Attr("r", "0.5"), h.Attr("fill", "currentColor"), h.Attr("stroke", "none")]),
  ]);
}

/** Crisp 13px spinner for pending states */
export function SpinnerIcon(size = 13) {
  return h.svg(svgBase(size, [h.Class("icon spinner")]), [
    h.path([h.Attr("d", "M8 2.25a5.75 5.75 0 1 1-4.8 2.55")]),
  ]);
}

/** Subtle connected / live signal icon */
export function WifiIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M2.25 6.25a8.25 8.25 0 0 1 11.5 0")]),
    h.path([h.Attr("d", "M4.5 8.75a5 5 0 0 1 7 0")]),
    h.path([h.Attr("d", "M6.75 11.25a1.85 1.85 0 0 1 2.5 0")]),
    h.circle([h.Attr("cx", "8"), h.Attr("cy", "13.1"), h.Attr("r", "0.65"), h.Attr("fill", "currentColor"), h.Attr("stroke", "none")]),
  ]);
}

/** Subtle offline / disconnected signal icon */
export function WifiOffIcon(size = 13) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M2.25 6.25a8.25 8.25 0 0 1 4.25-2.1")]),
    h.path([h.Attr("d", "M10.25 4.35a8.25 8.25 0 0 1 3.5 1.9")]),
    h.path([h.Attr("d", "M4.5 8.75a5 5 0 0 1 2.5-1.3")]),
    h.path([h.Attr("d", "M6.75 11.25a1.85 1.85 0 0 1 2.5 0")]),
    h.path([h.Attr("d", "M2.5 2.5l11 11")]),
  ]);
}

export type IssueStatus = "backlog" | "in_progress" | "done";
export type IssuePriority = "low" | "medium" | "high";

function renderStatusSvg(status: IssueStatus, size: number) {
  if (status === "done") {
    return h.svg(svgBase(size, [h.Attr("stroke", "none")]), [
      h.circle([h.Attr("cx", "8"), h.Attr("cy", "8"), h.Attr("r", "5.75"), h.Attr("fill", "var(--emerald)")]),
      h.path([
        h.Attr("d", "M5.45 8.15l1.7 1.7 3.4-3.55"),
        h.Attr("fill", "none"),
        h.Attr("stroke", "var(--bg-canvas)"),
        h.Attr("stroke-width", "1.65"),
        h.Attr("stroke-linecap", "round"),
        h.Attr("stroke-linejoin", "round"),
      ]),
    ]);
  }
  if (status === "in_progress") {
    return h.svg(svgBase(size), [
      h.circle([
        h.Attr("cx", "8"),
        h.Attr("cy", "8"),
        h.Attr("r", "5.5"),
        h.Attr("stroke", "var(--amber)"),
        h.Attr("stroke-width", "1.45"),
      ]),
      h.path([
        h.Attr("d", "M8 4.4a3.6 3.6 0 0 1 0 7.2Z"),
        h.Attr("fill", "var(--amber)"),
        h.Attr("stroke", "none"),
      ]),
    ]);
  }
  return h.svg(svgBase(size), [
    h.circle([
      h.Attr("cx", "8"),
      h.Attr("cy", "8"),
      h.Attr("r", "5.5"),
      h.Attr("stroke", "var(--text-muted)"),
      h.Attr("stroke-width", "1.45"),
      h.Attr("stroke-dasharray", "2.15 2.15"),
    ]),
  ]);
}

/** Reactive Linear-style status glyph (backlog dotted, in_progress half-amber, done emerald check) */
export function StatusIcon(status: () => IssueStatus, size = 14) {
  return h.span([h.Class(() => `status-glyph status-glyph-${status()}`)], [
    () => renderStatusSvg(status(), size),
  ]);
}

/** Reactive Linear-style 3-bar signal priority icon */
export function PriorityIcon(priority: () => IssuePriority, size = 14) {
  const activeColor = () => {
    const p = priority();
    if (p === "high") return "var(--red)";
    if (p === "medium") return "var(--amber)";
    return "var(--text-secondary)";
  };
  const dim = "var(--border-hover)";

  return h.svg(
    [
      h.Attr("viewBox", "0 0 16 16"),
      h.Attr("width", size),
      h.Attr("height", size),
      h.Attr("fill", "none"),
      h.Attr("aria-hidden", "true"),
      h.Class(() => `icon prio-icon prio-icon-${priority()}`),
    ],
    [
      h.rect([
        h.Attr("x", "2.5"),
        h.Attr("y", "9.5"),
        h.Attr("width", "2.5"),
        h.Attr("height", "3.75"),
        h.Attr("rx", "0.75"),
        h.Attr("fill", () => activeColor()),
      ]),
      h.rect([
        h.Attr("x", "6.75"),
        h.Attr("y", "6.5"),
        h.Attr("width", "2.5"),
        h.Attr("height", "6.75"),
        h.Attr("rx", "0.75"),
        h.Attr("fill", () => (priority() === "low" ? dim : activeColor())),
      ]),
      h.rect([
        h.Attr("x", "11"),
        h.Attr("y", "3.25"),
        h.Attr("width", "2.5"),
        h.Attr("height", "10"),
        h.Attr("rx", "0.75"),
        h.Attr("fill", () => (priority() === "high" ? activeColor() : dim)),
      ]),
    ],
  );
}

/** Counter-clockwise refresh/reset arrow for Clear Cache */
export function RotateCcwIcon(size = 12) {
  return h.svg(svgBase(size), [
    h.path([h.Attr("d", "M2.75 4.25v3h3")]),
    h.path([h.Attr("d", "M3.1 7.25a5.25 5.25 0 1 1 .95 4.5")]),
  ]);
}

/** Minimal GitHub Octocat mark for source link */
export function GitHubIcon(size = 13) {
  return h.svg(
    [
      h.Attr("viewBox", "0 0 16 16"),
      h.Attr("width", size),
      h.Attr("height", size),
      h.Attr("fill", "currentColor"),
      h.Attr("aria-hidden", "true"),
      h.Class("icon"),
    ],
    [
      h.path([
        h.Attr(
          "d",
          "M8 0.75a7.25 7.25 0 0 0-2.29 14.13c.36.07.5-.16.5-.35v-1.23c-2.02.44-2.45-.97-2.45-.97-.33-.84-.81-1.06-.81-1.06-.66-.45.05-.44.05-.44.73.05 1.11.75 1.11.75.65 1.11 1.7.79 2.12.6.07-.47.25-.79.46-.97-1.61-.18-3.31-.81-3.31-3.59 0-.79.28-1.44.75-1.95-.08-.18-.33-.92.07-1.92 0 0 .61-.2 2 .74a6.97 6.97 0 0 1 3.64 0c1.39-.94 2-.74 2-.74.4 1 .15 1.74.07 1.92.47.51.75 1.16.75 1.95 0 2.79-1.7 3.41-3.32 3.59.26.22.49.66.49 1.34v1.98c0 .19.13.42.5.35A7.25 7.25 0 0 0 8 0.75Z",
        ),
      ]),
    ],
  );
}
