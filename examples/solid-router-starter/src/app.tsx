/**
 * SolidJS 2.0 JSX + `@solidjs/router` 2.x + `@doeixd/uivm/solid-router` blueprint
 * (plus a standalone router-free `@doeixd/uivm/solid` example at the bottom).
 *
 * Drop this module into any Solid 2 + `@solidjs/vite-plugin` (`start: true`) app
 * with `@solidjs/router@2.0.0-next.*` installed.
 */
import { For, Show } from "solid-js";
import {
  createRouter,
  defineRoutes,
  intentPreload,
  useLocation,
  useParams,
} from "@solidjs/router";
import { createSseTransport, hydrateClient, type IvmClient } from "@doeixd/uivm/client";
import { UivmProvider, useView } from "@doeixd/uivm/solid";
import { createSolidRouterBridge, type SolidIvmViewHandle } from "@doeixd/uivm/solid-router";
import {
  allProjectsView,
  allViews,
  appRouter,
  db,
  filtersUrl,
  issueDetailRoute,
  issueDetailView,
  issues,
  overviewRoute,
  projectIssuesRoute,
  projectIssuesView,
  type Issue,
} from "./shared.js";

let browserClient: IvmClient | undefined;
export function getClient(): IvmClient | undefined {
  if (typeof window === "undefined") return undefined;
  if (!browserClient) {
    browserClient = db.createClient({
      transport: createSseTransport({
        url: "/api/uivm/events",
        controlUrl: "/api/uivm/control",
      }),
      views: allViews,
    });
    const ssr = (window as { __UIVM_SSR__?: any }).__UIVM_SSR__;
    if (ssr) hydrateClient(browserClient, ssr);
  }
  return browserClient;
}

export const bridge = createSolidRouterBridge(getClient, {
  routeTable: appRouter.routerDef.routeTable,
  queryTables: [filtersUrl],
  globalViews: [allProjectsView],
  parkMs: 30_000,
});

function OverviewPage() {
  const projects = bridge.useView(allProjectsView);
  return (
    <section>
      <h1>Projects ({projects.count()})</h1>
      <Show when={projects.ready()} fallback={<p>Loading projects…</p>}>
        <ul>
          <For each={projects.rows()}>
            {(project) => (
              <li>
                <a href={Router.paths.projects(project.id).issues}>{project.name}</a>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

/**
 * Fine-grained incremental row component: subscribes ONLY to `list.row(id)`.
 * Editing one issue's `done` or `title` updates only this row without notifying siblings.
 */
function IssueRow(props: { readonly list: SolidIvmViewHandle<Issue>; readonly id: string }) {
  const cell = props.list.row(props.id);
  return (
    <Show when={cell.value()}>
      {(issue) => (
        <li data-waiting={cell.waiting() ? "true" : undefined}>
          <input
            type="checkbox"
            checked={issue().done}
            onChange={(e) =>
              props.list.mounted.tx.patch(issues, props.id, { done: e.currentTarget.checked })
            }
          />
          <a href={Router.paths.projects(issue().projectId).issues(props.id)}>{issue().title}</a>
          <Show when={cell.waiting()}>
            <span> (saving…)</span>
          </Show>
        </li>
      )}
    </Show>
  );
}

function IssuesPage() {
  const list = bridge.useView(projectIssuesView);
  return (
    <section>
      <h1>
        Issues ({list.count()})
        <Show when={list.refreshing()}>
          <span> — refreshing…</span>
        </Show>
      </h1>
      <Show when={list.error()}>
        {(err) => (
          <div role="alert">
            <span>Failed to load issues: {String(err())} </span>
            <button type="button" onClick={() => list.retry()}>
              Retry
            </button>
          </div>
        )}
      </Show>
      <Show when={list.ready()} fallback={<p>Loading issues…</p>}>
        <ul>
          <For each={list.successKeys()}>
            {(id) => <IssueRow list={list} id={id} />}
          </For>
        </ul>
        <Show when={list.mounted.hasMore?.()}>
          <button type="button" onClick={() => list.mounted.loadMore(20)}>
            Load more
          </button>
        </Show>
      </Show>
    </section>
  );
}

function IssueDetailPage() {
  const detail = bridge.useView(issueDetailView);
  return (
    <Show when={detail.ready()} fallback={<p>Loading issue…</p>}>
      <Show when={detail.value()} fallback={<p>Issue not found.</p>}>
        {(issue) => (
          <article>
            <a href={Router.paths.projects(issue().projectId).issues}>← Back to issues</a>
            <h1>{issue().title}</h1>
          </article>
        )}
      </Show>
    </Show>
  );
}

// Unified route contracts lower cleanly into `@solidjs/router` 2.x with ZERO duplicated paths/views!
export const Router = createRouter({
  preloadLinks: intentPreload(),
  routes: defineRoutes([
    bridge.route({ contract: overviewRoute, component: OverviewPage }),
    bridge.route({ contract: projectIssuesRoute, component: IssuesPage }),
    bridge.route({ contract: issueDetailRoute, component: IssueDetailPage }),
  ]),
});

export default function App() {
  return (
    <Router>
      {(props) => {
        bridge.sync({ location: useLocation(), params: useParams() });
        return <main>{props.children}</main>;
      }}
    </Router>
  );
}

// ---------------------------------------------------------------------------
// Router-free `@doeixd/uivm/solid` equivalent (`UivmProvider` + `useView`)
// ---------------------------------------------------------------------------

function StandaloneIssuesList(props: { readonly projectId: string }) {
  const list = useView(projectIssuesView, {
    params: () => ({ projectId: props.projectId }),
    keepPreviousData: true,
  });
  return (
    <section>
      <h2>
        Issues ({list.count()})
        <Show when={list.refreshing()}>
          <span> — refreshing…</span>
        </Show>
      </h2>
      <Show when={list.ready()} fallback={<p>Loading…</p>}>
        <ul>
          <For each={list.successKeys()}>
            {(id) => {
              const cell = list.row(id);
              return (
                <Show when={cell.value()}>
                  {(issue) => <li>{issue().title}</li>}
                </Show>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}

/** Drop-in router-free Solid 2 JSX example using `@doeixd/uivm/solid` directly. */
export function StandaloneIssuesWidget(props: { readonly client: IvmClient; readonly projectId: string }) {
  return (
    <UivmProvider client={props.client}>
      <StandaloneIssuesList projectId={props.projectId} />
    </UivmProvider>
  );
}
