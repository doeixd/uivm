import { defineBundle } from "@doeixd/uivm/pipeline";
import { issueDetailView, projectIssuesView } from "./views.js";

export const issueBundle = defineBundle({
  list: projectIssuesView,
  detail: issueDetailView,
  first: 10,
  maxBytes: 128 * 1024,
});
