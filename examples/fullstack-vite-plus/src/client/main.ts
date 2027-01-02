import { renderedPrefix, warmPagePrefix } from "./page-prefix.js";
import { createRouteResumeClient } from "@doeixd/uivm/pipeline";
import { resumableViews } from "../shared/issue-bundle.js";
import { createIssueBundleClient } from "./issue-bundle.js";
import { prefixEnabled } from "../shared/issue-navigation.js";
import { createPulseControlFetch } from "./control-fetch.js";
import { bindPulseCache } from "./route-cache.js";
import { orderedControl, demoClientId } from "./services.js";
import { createBrowserClient } from "@doeixd/uivm/client";
import { hydrate, type MountHandle } from "@doeixd/uivm/dom";
import { setApiDelayAction, switchRoleAction } from "../shared/actions.js";
import { pulseDb } from "../shared/tables.js";
import { createReadTracer } from "@doeixd/uivm/devtools";
import { issueDetailView, issueBodyView, issueDiscussionView, projectIssueDetailsView } from "../shared/views.js";
import { createPulseApp, type PulseAppOutlet } from "./App.js";
import { createIssueWarmingCoordinator, projectListConfirmed, pulseScheduler } from "./issue-warming.js";
import { pulseBrowserRouterDef, warmInitialBrowserSurfaces } from "./router-browser.js";
import type { AppControls } from "./services.js";

if (import.meta.env.VITE_STATIC_DEMO === "true") {
  void import("./static-demo.js").then(({ bootstrapStaticDemo }) => bootstrapStaticDemo());
} else {
  const pulseClientId = demoClientId();
  const clientQuery = `?clientId=${encodeURIComponent(pulseClientId)}`;

  // One-call browser bootstrap: SSE + persistent offline queue + BroadcastChannel + SSR hydration + router!
  const bundle = createIssueBundleClient();
  const resumes: { view: string; reused: number; received: number }[] = [];
  const resume = createRouteResumeClient({
    views: resumableViews,
    // Only the conditional subscription waits. Render cached rows and start
    // the other requests while the disk read finishes.
    waitForRestoreMs: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)?.type === "reload" ? 180 : 0,
    ...(import.meta.env.MODE === "benchmark" && {
      onResume: (view: string, reused: number, received: number) => resumes.push({ view, reused, received }),
    }),
  });
  const browser = createBrowserClient(pulseDb, {
    wrapTransport(transport) {
      const wire = resume.wrap(transport);
      return bundle ? bundle.wrap(wire) : wire;
    },
    router: pulseBrowserRouterDef,
    views: [...pulseBrowserRouterDef.views, projectIssueDetailsView, issueBodyView, issueDiscussionView],
    sse: {
      fetch: createPulseControlFetch(fetch, (cut, params): boolean => {
        const read = client.coverage(issueDetailView, params);
        return read.pendingCutId === cut && read.source === "batch" && read.editable;
      }),
      url: `/api/uivm/events${clientQuery}`,
      controlUrl: `/api/uivm/control${clientQuery}`,
      headers: { "x-pulse-client-id": pulseClientId },
    },
    cutIdPrefix: `cut:${pulseClientId}`,
    offline: `pulse:offline-queue:${pulseClientId}`,
    broadcast: `pulse:local:${pulseClientId}`,
    ssrExtra: { role: "admin" as "admin" | "member", apiDelayMs: 0 },
    clientOptions: {
      scheduler: pulseScheduler,
    },
  });
  const { client, router, ssrExtra, setOnline } = browser;
  bundle?.bind(client);
  // Only public reads. Keep viewer-specific state and optimistic writes out.
  const reload = bindPulseCache(client, pulseClientId, !browser.ssr, undefined, resume);
  const warming = createIssueWarmingCoordinator(client, router, bundle);
  if (bundle) warming.attach({ clear: bundle.cancelPending, dispose: bundle.cancelPending });

  // Start before the lazy route module and hydration mount. The rendered order
  // reflects local filters. Snapshot membership limits which hints we accept.
  if (prefixEnabled && browser.ssr) {
    const match = router.current();
    const projectId = match.params.projectId;
    if (projectId && (match.id === "issues" || match.id === "projectIndex")) {
      const rows = browser.ssr.snapshot.tables.issues ?? [];
      const ids = renderedPrefix(projectId, rows, document);
      const prefix = warmPagePrefix(client, projectId);
      warming.attach(prefix);
      prefix.update(ids);
    }
  }

  // Sync initial pre-paint theme attribute, SSR role, and artificial API delay
  client.db.theme.set({
    mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
  });
  client.db.runtime.set({ role: ssrExtra.role, apiDelayMs: ssrExtra.apiDelayMs });

  const writeRole = orderedControl();
  const writeDelay = orderedControl();
  let roleGen = 0;
  let delayGen = 0;
  let confirmedRole: "admin" | "member" = ssrExtra.role;
  let confirmedDelayMs: number = ssrExtra.apiDelayMs;

  const controls: AppControls = {
    setOnline,
    async setRole(role) {
      const gen = ++roleGen;
      client.db.runtime.set({ role });
      try {
        const res = await writeRole(() => client.action(switchRoleAction, { role }));
        confirmedRole = res.role;
        if (gen === roleGen) {
          client.db.runtime.set({ role: res.role });
        }
      } catch (err) {
        if (gen === roleGen) {
          client.db.runtime.set({ role: confirmedRole });
        }
        throw err;
      }
    },
    async setApiDelay(delayMs) {
      const gen = ++delayGen;
      client.db.runtime.set({ apiDelayMs: delayMs });
      try {
        const res = await writeDelay(() => client.action(setApiDelayAction, { delayMs }));
        confirmedDelayMs = res.delayMs;
        if (gen === delayGen) {
          client.db.runtime.set({ apiDelayMs: res.delayMs });
        }
      } catch (err) {
        if (gen === delayGen) {
          client.db.runtime.set({ apiDelayMs: confirmedDelayMs });
        }
        throw err;
      }
    },
  };

  let disposed = false;
  // SSR cannot see the tab ID. Reconcile a reload with the tab's live server settings.
  void fetch(`/api/uivm/role${clientQuery}`, { cache: "no-store" })
    .then(response => response.ok ? response.json() : undefined)
    .then(settings => {
      if (disposed || !settings) return;
      if (!roleGen && (settings.role === "admin" || settings.role === "member")) {
        confirmedRole = settings.role;
        client.db.runtime.set({ role: confirmedRole });
      }
      if (!delayGen && Number.isFinite(settings.apiDelayMs)) {
        confirmedDelayMs = settings.apiDelayMs;
        client.db.runtime.set({ apiDelayMs: confirmedDelayMs });
      }
    })
    .catch(() => { /* Keep SSR defaults while offline. */ });

  let appOutlet: PulseAppOutlet | undefined;
  let appHandle: MountHandle | undefined;
  let stopTracing: (() => void) | undefined;
  let dtDispose: (() => void) | undefined;
  let dtThemeUnsub: (() => void) | undefined;

  const mountApp = () => {
    if (disposed) return;
    appHandle = hydrate("#app", () =>
      createPulseApp(client, router, controls, {
        warming,
        onOutlet: (outlet) => {
          appOutlet = outlet;
        },
      }),
    );

    if (import.meta.env.MODE === "benchmark") {
      const traces = createReadTracer(client);
      stopTracing = traces.dispose;
      const listReady = () => projectListConfirmed(client, router.current().params.projectId);
      let confirmed = listReady();
      if (!confirmed) {
        const stop = client.subscribeEvents(event => {
          // Frame events precede reconciliation. A stale or failed frame
          // must not start the benchmark against an SSR-only list.
          if (event.type === "cut:frame" && event.view === "projectIssues") {
            queueMicrotask(() => {
              if (!listReady()) return;
              confirmed = true;
              stop();
            });
          }
        });
      }
      Object.assign(window, {
        pulseTrace: (issueId: string) => traces.begin(issueDetailView, {
          projectId: router.current().params.projectId!, issueId,
        }),
        pulseResumes: () => resumes.slice(),
        pulseLastTrace: () => traces.snapshot().at(-1),
        pulseCuts: () => client.activeCuts(),
        // Snapshot before navigating from Settings. Keep keys and row data
        // out of benchmark reports, including failures and cold misses.
        pulseListState: () => {
          const projectId = router.current().params.projectId!;
          const read = (view: string, params?: { projectId: string }) => {
            const { source, freshness, state } = client.coverage(view, params);
            return { source, freshness, state };
          };
          return {
            pending: bundle?.pendingPage("projectIssues", projectId) ?? false,
            page: read("projectIssues", { projectId }),
            index: read("projectIssueIndex", { projectId }),
            comments: read("issueCommentCounts"),
            stats: read("projectStats"),
          };
        },
        pulseConfirmed: () => confirmed,
        // Only inspect at measurement boundaries. Per-frame sampling uses pulseCuts.
        pulseMetrics: () => {
          const { scheduler: { cache, metrics }, warming } = client.inspect();
          const policy = warming?.[0];
          if (cache.parkedViews > cache.maxViews || cache.estimatedBytes > cache.maxBytes) {
            throw new Error("Warm cache exceeds its configured budget");
          }
          return {
            activeCuts: client.activeCuts(),
            parkedViews: cache.parkedViews,
            parkedBytes: cache.estimatedBytes,
            prefetchedBytesUsed: metrics.prefetchedBytesUsed,
            prefetchedBytesWasted: metrics.prefetchedBytesWasted,
            promotions: metrics.promotions,
            evictions: metrics.evictions,
            ...(policy && {
              sweepBytes: policy.payloadBytes,
              sweepTransfers: policy.transfers,
              sweepLookahead: policy.limit,
              warmVisits: policy.hits,
              unclaimedMembers: policy.unclaimedMembers,
              unusedMembers: Object.values(policy.buckets).reduce((n, b) => n + b.samples - b.used, 0),
            }),
          };
        },
      });
    }
    if (import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEVTOOLS === "true") {
      void import("@doeixd/uivm/devtools").then(({ mountDevtools }) => {
        if (disposed) return;
        const dt = mountDevtools(client, {
          position: "bottom-right",
          outlet: appOutlet,
          theme: client.db.theme.get().mode === "light" ? "light" : "dark",
        });
        dtDispose = () => dt.unmount();
        dtThemeUnsub = client.db.theme.subscribe((state) => {
          dt.setTheme(state.mode === "light" ? "light" : "dark");
        });
      });
    }
  };

  const warmPromise = warmInitialBrowserSurfaces(router);
  if (warmPromise) {
    void warmPromise.then(mountApp, mountApp);
  } else {
    mountApp();
  }

  import.meta.hot?.dispose(() => {
    disposed = true;
    reload.dispose();
    dtThemeUnsub?.();
    stopTracing?.();
    dtDispose?.();
    appHandle?.unmount();
    warming.dispose();
    browser.dispose();
  });
}
