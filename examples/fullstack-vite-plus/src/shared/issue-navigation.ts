import { defineListDetail, defineWarmPolicy, type PreviewOf } from "@doeixd/uivm/client";
import { issueBodyView, issueDetailView, projectIssueIndexView, projectIssuesView } from "./views.js";

// Only the dedicated comparison build reads these switches.
const comparison = import.meta.env?.MODE === "benchmark" && typeof window !== "undefined"
  ? sessionStorage.getItem("pulse:comparison") : null;
export const bundleEnabled = import.meta.env?.MODE === "benchmark"
  ? comparison === "bundle"
  : import.meta.env?.VITE_PULSE_BUNDLE !== "false" && import.meta.env?.VITE_PULSE_PREFIX !== "true";
export const prefixEnabled = !bundleEnabled && (import.meta.env?.MODE === "benchmark"
  ? comparison === "prefix"
  : import.meta.env?.VITE_PULSE_PREFIX === "true");
const warm = comparison !== "off" && comparison !== "reuse";
export const sweepMode = comparison === "auto" ? "auto" : comparison === "observe" ? "observe" : undefined;
const detail = {
  hover: { dwellMs: 50 },
  focus: true,
  touch: { visible: 6, settleMs: 350 },
};
const budget = { concurrent: 2, maxDetailLeases: 6, respectSaveData: true, pauseWhenHidden: true };
const common = {
  detail: issueDetailView,
  params: (issue: { id: string; projectId: string }) => ({
    projectId: issue.projectId, issueId: issue.id,
  }),
  preview: comparison === "off" || comparison === "warm" ? false : "auto",
} as const;

// The visible list stays paginated. Only the lean rows are warmed in bulk.
export const issueNavigation = defineListDetail({
  ...common, list: projectIssuesView,
  warm: warm && defineWarmPolicy({
    detail: { ...detail, viewport: { settleMs: 500 }, smallList: { maxRows: 12, settleMs: 1500 } },
    budget: { ...budget, maxDetailLeases: 20, maxBufferedBytes: 1024 * 1024 },
    retain: { ttlMs: 120_000 },
    list: { window: { settleMs: 280, chunkSize: 75, maxRows: 400 } },
  }),
});

// A parked overflow row can supply the full body while discussion membership
// is still unknown. This relationship never schedules its own reads.
export const issueBodyNavigation = defineListDetail({
  ...common, list: issueBodyView, warm: false,
});

// The app shell supplies the available projects. Index rows supply all issue IDs.
export const detailSweep = {
  maxRows: 400, batchSize: 48, pipeline: 3, targetBatchBytes: 48 * 1024,
  settleMs: 350, ttlMs: 30 * 60_000,
};

// Once on detail, the live sibling index supplies the same header projection.
export const siblingNavigation = defineListDetail({
  ...common, list: projectIssueIndexView,
  warm: warm && defineWarmPolicy({
    detail: {
      ...detail,
      hover: { dwellMs: 0 },
      adjacent: { before: 3, after: 3, priority: "user-visible" },
    },
    // The entire ±3 ring can share one delayed control wave.
    budget: { ...budget, concurrent: 6 },
    retain: { ttlMs: detailSweep.ttlMs },
  }),
});
export type IssuePreview = PreviewOf<typeof issueNavigation>;
