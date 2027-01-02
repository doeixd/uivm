import { defineBundle } from "@doeixd/uivm/pipeline";
import { activeProjectView, issueDetailView, projectIssueIndexView, projectIssuesView } from "./views.js";

export const issueBundle = defineBundle({
  parent: activeProjectView,
  list: projectIssuesView,
  detail: issueDetailView,
  first: 10,
  index: { view: projectIssueIndexView, maxRows: 500, maxBytes: 128 * 1024 },
  maxBytes: 256 * 1024,
  sameWatermark: true,
});
