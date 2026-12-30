/**
 * Browser-only code-split router definition using lazy surface loaders for
 * `IssuesPage`, `IssueDetailPage`, and `SettingsPage` while keeping `OverviewPage`
 * and `ProjectLayout` eager.
 *
 * SSR (`src/server/runtime.ts`) and unit tests keep using eager surfaces from
 * `src/client/router.ts` so synchronous SSR rendering never suspends.
 */
import { resolveLazySurface, type LazySurface } from "@doeixd/uivm/router";
import { filtersUrl, pulseRouterDef } from "../shared/routes.js";
import { OverviewPage } from "./surfaces/OverviewPage.js";
import { ProjectLayout } from "./surfaces/ProjectLayout.js";
import type { PulseRouter } from "./services.js";

const loadIssuesPage: LazySurface<any> = async () => {
  const { IssuesPage } = await import("./surfaces/IssuesPage.js");
  // Fetch the likely next chunk while the list is in use. A failed prefetch
  // leaves the lazy route retryable. Save-Data users load it on demand.
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (!connection?.saveData) void resolveLazySurface(loadIssueDetailPage).catch(() => {});
  return IssuesPage;
};
const loadIssueDetailPage: LazySurface<any> = () =>
  import("./surfaces/IssueDetailPage.js").then((m) => m.IssueDetailPage);
const loadSettingsPage: LazySurface<any> = () =>
  import("./surfaces/SettingsPage.js").then((m) => m.SettingsPage);

export const pulseBrowserRouterDef = pulseRouterDef.withSurfaces(
  {
    overview: OverviewPage,
    project: ProjectLayout,
    projectIndex: loadIssuesPage,
    issues: loadIssuesPage,
    issueDetail: loadIssueDetailPage,
    settings: loadSettingsPage,
  },
  {
    queryTables: [filtersUrl],
    cache: {
      parkMs: 120_000,
      maxParked: 64,
      prefetchTtlMs: 120_000,
      restoreScroll: true,
    },
  },
);

/**
 * If the initial browser URL matches any lazy route surface (e.g. deep-linked
 * SSR HTML for `/projects/p-core/issues`), resolve those chunks into UIVM's
 * shared lazy surface cache before `hydrate("#app", ...)` so hydration renders
 * synchronously with zero flash. Returns `null` when all matched surfaces are
 * already eager (e.g. `/` OverviewPage).
 */
export function warmInitialBrowserSurfaces(router: PulseRouter): Promise<void> | null {
  const pending: Array<Promise<unknown>> = [];
  for (const layer of router.current().chain) {
    const surface = layer.route.surface as unknown;
    if (
      typeof surface === "function" &&
      typeof (surface as { resolve?: unknown }).resolve !== "function"
    ) {
      pending.push(resolveLazySurface(surface as LazySurface<any>));
    }
  }
  if (pending.length === 0) return null;
  return Promise.all(pending).then(() => undefined);
}
