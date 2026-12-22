/**
 * Server-side HTML renderer for Pulse using `@doeixd/uivm/ssr`:
 * - Zero browser / jsdom dependency
 * - Renders the exact same SolidJS 2.0 `createPulseApp` + nested `ProjectLayout` +
 *   `IssuesPage` / `IssueDetailPage` / `OverviewPage` / `SettingsPage` to XSS-escaped HTML
 * - Leaves zero leaked clients, routers, or Solid owners after each request
 */
import { createSignal } from "solid-js";
import { hydrateClient, type ConfirmedSnapshot } from "@doeixd/uivm/client";
import { renderToHtml, renderToHtmlStream } from "@doeixd/uivm/ssr";
import { pulseDb } from "../shared/tables.js";
import { allPulseViews } from "../shared/views.js";
import { createPulseApp } from "../client/App.js";
import { createPulseRouter, type AppControls } from "../client/router.js";
import type { DemoRole, PulseServerRuntime } from "./runtime.js";

export interface PulseSsrResult {
  readonly html: string;
  readonly snapshot: ConfirmedSnapshot;
  readonly role: DemoRole;
}

function buildSsrApp(runtime: PulseServerRuntime, urlOrPath: string) {
  const parsed = new URL(urlOrPath, "http://localhost");
  const fullPath = `${parsed.pathname}${parsed.search}`;
  const snapshot = runtime.ssrSnapshotForPath(parsed.pathname);
  const role = runtime.getRole();

  const ssrClient = pulseDb.createClient({
    transport: {
      send() {},
      onMessage: () => () => {},
    },
    views: allPulseViews,
  });
  hydrateClient(ssrClient, snapshot);
  const ssrRouter = createPulseRouter(ssrClient, fullPath);

  const [online] = createSignal(true);
  const [queuedCount] = createSignal(0);
  const [roleSig] = createSignal<DemoRole>(role);
  const controls: AppControls = {
    online,
    queuedCount,
    role: roleSig,
    setOnline() {},
    async setRole() {},
  };

  const cleanup = () => {
    try {
      ssrRouter.dispose();
    } catch {
      /* ignore */
    }
    try {
      ssrClient.dispose();
    } catch {
      /* ignore */
    }
  };

  return { ssrClient, ssrRouter, controls, snapshot, role, cleanup };
}

/** Synchronously renders a full Pulse route to XSS-safe HTML + confirmed hydration snapshot. */
export function renderPulsePageHtml(
  runtime: PulseServerRuntime,
  urlOrPath: string,
): PulseSsrResult {
  const { ssrClient, ssrRouter, controls, snapshot, role, cleanup } = buildSsrApp(
    runtime,
    urlOrPath,
  );
  try {
    const html = renderToHtml(() => createPulseApp(ssrClient, ssrRouter, controls));
    return { html, snapshot, role };
  } finally {
    cleanup();
  }
}

/** Streams a full HTML document over a Web Standard ReadableStream for production Node/Edge servers. */
export function renderPulsePageStream(
  runtime: PulseServerRuntime,
  urlOrPath: string,
  templateHtml: string,
): ReadableStream<Uint8Array> {
  const { ssrClient, ssrRouter, controls, snapshot, role, cleanup } = buildSsrApp(
    runtime,
    urlOrPath,
  );
  const ssrScript = `<script>window.__UIVM_SSR__=${JSON.stringify({
    snapshot,
    role,
  }).replace(/</g, "\\u003c")};</script>`;
  const withScript = templateHtml.replace("<!--uivm-ssr-->", ssrScript);
  const marker = "<!--uivm-ssr-html-->";
  const markerIdx = withScript.indexOf(marker);
  const before = markerIdx >= 0 ? withScript.slice(0, markerIdx) : withScript;
  const after = markerIdx >= 0 ? withScript.slice(markerIdx + marker.length) : "";

  return renderToHtmlStream(
    () => {
      try {
        return createPulseApp(ssrClient, ssrRouter, controls);
      } finally {
        queueMicrotask(cleanup);
      }
    },
    { before, after },
  );
}
