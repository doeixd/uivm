import { createBundleClient } from "@doeixd/uivm/pipeline";
import { issueBundle } from "../shared/issue-bundle.js";
import { bundleEnabled } from "../shared/issue-navigation.js";
import type { pulseDb, UiState } from "../shared/tables.js";

export function createIssueBundleClient() {
  if (!bundleEnabled) return;
  let readUi: (() => UiState) | undefined;
  const binding = createBundleClient(issueBundle, {
    // Issue routes already request their own page or exact detail.
    fromParent: () => /\/projects\/[^/]+\/settings\/?$/.test(location.pathname),
    selected(params) {
      const ui = readUi?.();
      const siblings = ui?.siblingList;
      if (siblings && siblings.projectId === params[issueBundle.scope.key]?.[0] &&
          ui.focusedIssueId && siblings.ids.includes(ui.focusedIssueId)) return ui.focusedIssueId;
    },
    enabled() {
      // Search and local filters can reorder the first visible page.
      const query = new URLSearchParams(location.search);
      return !query.get("q") && (query.get("status") ?? "all") === "all" &&
        (query.get("priority") ?? "all") === "all";
    },
  });
  return {
    ...binding,
    bind(client: ReturnType<typeof pulseDb.createClient>) {
      readUi = () => client.db.ui.get();
      binding.bind(client);
      client.onDispose(() => { readUi = undefined; });
    },
  };
}
