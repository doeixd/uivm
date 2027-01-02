import type { IvmClient } from "@doeixd/uivm/client";
import { issueDetailView } from "../shared/views.js";

/** Preserve the rendered filter order, checking membership against the
 * hydrated project. Never use keys inferred from URL patterns or other lists. */
export function renderedPrefix(projectId: string, rows: readonly Record<string, unknown>[], root: ParentNode) {
  const allowed = new Set(rows.filter(row => row.projectId === projectId).map(row => row.id));
  const keys = new Set<string>();
  for (const node of Array.from(root.querySelectorAll<HTMLElement>("[data-issue-row]"))) {
    const key = node.dataset.issueRow;
    if (key && allowed.has(key)) keys.add(key);
    if (keys.size === 10) break;
  }
  return [...keys];
}

/** The rendered page provides hints only. Issue details, including comments,
 * always come from a normal independently authorized scoped subscription. */
export function warmPagePrefix(client: IvmClient, projectId: string) {
  let started = false;
  let handle: ReturnType<IvmClient["demand"]> | undefined;
  const clear = () => {
    started = true;
    handle?.release();
    handle = undefined;
  };
  return {
    update(order: readonly string[]) {
      if (started || !order.length) return;
      started = true;
      if (!projectId || globalThis.document?.hidden || globalThis.navigator?.onLine === false ||
          (globalThis.navigator as Navigator & { connection?: { saveData?: boolean } })?.connection?.saveData) return;
      const ids = order.slice(0, 10).filter(issueId => {
        const read = client.coverage(issueDetailView, { projectId, issueId });
        return !read.pendingCutId && read.state !== "loading" &&
          !(read.freshness === "live" && (read.state === "complete" || read.state === "empty"));
      });
      if (!ids.length) return;
      handle = client.demand(issueDetailView, { projectId: [projectId], issueId: ids }, {
        priority: "user-visible", reason: "viewport", ttlMs: 120_000,
      });
    },
    clear,
    dispose: clear,
  };
}
