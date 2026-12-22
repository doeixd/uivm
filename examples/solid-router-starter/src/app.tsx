/**
 * SolidJS 2.0 JSX + `@solidjs/router` 2.x + `@doeixd/uivm/solid-router` blueprint.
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
import { createSolidRouterBridge } from "@doeixd/uivm/solid-router";
import {
  allProjectsView,
  allViews,
  db,
  filtersUrl,
  issueDetailView,
  issues,
  projectIssuesView,
  route,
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
  routeTable: route,
  queryTables: [filtersUrl],
  globalViews: [allProjectsView],
  parkMs: 30_000,
});

function OverviewPage() {
  const projects = bridge.useView(allProjectsView);
  return (
    <section>
      <h1>Projects ({projects.count()})</h1>
      <ul>
        <For each={projects.rows()}>
          {(project) => (
            <li>
              <a href={Router.paths.projects(project.id).issues}>{project.name}</a>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}

function IssuesPage() {
  const list = bridge.useView(projectIssuesView);
  return (
    <section>
      <h1>Issues ({list.count()})</h1>
      <ul>
        <For each={list.rows()}>
          {(issue) => (
            <li>
              <input
                type="checkbox"
                checked={issue.done}
                onChange={(e) => list.mounted.tx.patch(issues, issue.id, { done: e.currentTarget.checked })}
              />
              <a href={Router.paths.projects(issue.projectId).issues(issue.id)}>{issue.title}</a>
            </li>
          )}
        </For>
      </ul>
      <button type="button" onClick={() => list.mounted.loadMore(20)}>
        Load more
      </button>
    </section>
  );
}

function IssueDetailPage() {
  const detail = bridge.useView(issueDetailView);
  return (
    <Show when={detail.value()} fallback={<p>Loading issue…</p>}>
      {(issue) => (
        <article>
          <a href={Router.paths.projects(issue().projectId).issues}>← Back to issues</a>
          <h1>{issue().title}</h1>
        </article>
      )}
    </Show>
  );
}

export const Router = createRouter({
  preloadLinks: intentPreload(),
  routes: defineRoutes([
    bridge.route({ path: "/", views: [allProjectsView], component: OverviewPage }),
    bridge.route({
      path: "/projects/:projectId",
      children: [
        bridge.route({ path: "/issues", views: [projectIssuesView], component: IssuesPage }),
        bridge.route({ path: "/issues/:issueId", views: [issueDetailView], component: IssueDetailPage }),
      ],
    }),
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
