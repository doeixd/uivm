import { createBundleClient } from "@doeixd/uivm/pipeline";
import { issueBundle } from "../shared/issue-bundle.js";
import { bundleEnabled } from "../shared/issue-navigation.js";

export function createIssueBundleClient() {
  if (!bundleEnabled) return;
  return createBundleClient(issueBundle, {
    enabled() {
      // Search and local filters can reorder the first visible page.
      const query = new URLSearchParams(location.search);
      return !query.get("q") && (query.get("status") ?? "all") === "all" &&
        (query.get("priority") ?? "all") === "all";
    },
  });
}
