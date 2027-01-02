import { defineBundle } from "@doeixd/uivm/pipeline";
import { activeProjectView, issueDetailView, projectIssuesView } from "./views.js";

export const issueBundle = defineBundle({
  parent: activeProjectView,
  list: projectIssuesView,
  detail: issueDetailView,
  first: 10,
  maxBytes: 128 * 1024,
});
