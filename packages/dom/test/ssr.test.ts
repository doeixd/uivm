import { describe, expect, it } from "vitest";
import {
  createClient,
  createInMemoryTransport,
  createMemoryUrlAdapter,
  createServer,
  defineSurface,
  defineView,
  eq,
  hydrateClient,
  localSingleton,
  table,
} from "@doeixd/uivm-planner";
import { defineRoute, defineRouter } from "@doeixd/uivm-planner/router";
import { activeKeyedListCount, h, hydrate } from "../src/index.js";
import { mountRouterOutlet, routerLink } from "../src/router.js";
import { renderToHtml, renderToHtmlStream } from "../src/ssr.js";

interface Issue {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
}

describe("@doeixd/uivm/ssr — zero-dependency HTML SSR, streaming & zero-flash hydration", () => {
  it("renders h trees, keyedList, nested router outlets, forms & XSS-escaped text to HTML and streams via ReadableStream", async () => {
    const issues = table<Issue>("issues", { key: "id" });
    const route = localSingleton("route", { projectId: "p1" });

    const projectIssues = defineView({
      name: "ssrIssues",
      tables: { issues, route },
      query: (q, t) =>
        q
          .from({ issues: t.issues })
          .innerJoin({ route: t.route }, ({ issues: i, route: r }) => eq(i.projectId, r.projectId))
          .select(({ issues: i }) => ({ id: i.id, projectId: i.projectId, title: i.title, done: i.done }))
          .orderBy(({ issues: i }) => i.id),
    });

    const IssuesPage = defineSurface({ views: { issues: projectIssues } }, (req) =>
      h.section([h.Class("page")], [
        h.h1([], ["Issues"]),
        h.form([h.Attr("action", "/api/form"), h.Attr("method", "post")], [
          h.select([h.Value("medium")], [
            h.option([h.Value("low")], ["Low"]),
            h.option([h.Value("medium")], ["Medium"]),
          ]),
          h.textarea([h.Value("Initial <script>alert(1)</script> body")]),
        ]),
        h.list(req.views.issues, {
          tag: "ul",
          render: (entry, id) =>
            h.li([h.Attr("data-id", id)], [
              h.matchEntry(entry, {
                onSuccess: (row) => [
                  h.input([h.Type("checkbox"), h.Checked(() => row().done)]),
                  h.a([h.Href(`/issues/${id}`)], [h.text(() => row().title)]),
                ],
              }),
            ]),
        }),
      ]),
    );

    const routerDef = defineRouter({
      routes: [
        defineRoute({ id: "issues", path: "/projects/:projectId/issues", surface: IssuesPage }),
      ] as const,
      routeTable: route,
    });

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      views: [projectIssues],
      tables: [issues],
      initialData: {
        issues: [
          { id: "i1", projectId: "p1", title: "Ship <SSR> & HTML", done: true },
          { id: "i2", projectId: "p1", title: "Progressive enhancement", done: false },
          { id: "i3", projectId: "p2", title: "Hidden project", done: false },
        ],
      },
    });

    // 1. Server dehydrates confirmed snapshot & renders FULL HTML string with zero jsdom!
    const snap = routerDef.dehydrate(server, "/projects/p1/issues");
    const ssrClient = createClient({
      transport: { send() {}, onMessage: () => () => {} },
      views: [projectIssues],
      localTables: [route],
    });
    hydrateClient(ssrClient, snap);
    const ssrRouter = routerDef.createClientRouter(ssrClient, {
      adapter: createMemoryUrlAdapter("/projects/p1/issues"),
    });

    const html = renderToHtml(() => {
      const outlet = h.div([h.Class("outlet")]);
      mountRouterOutlet(outlet, ssrRouter);
      return h.div([h.Class("app-shell")], [
        h.a([...routerLink(ssrRouter, "issues", { projectId: "p1" })], ["Core Issues"]),
        outlet,
      ]);
    });

    ssrRouter.dispose();
    ssrClient.dispose();

    // Verify semantic HTML, real <a href>, aria-current="page", selected <option>, checked checkbox, & strict XSS escaping!
    expect(html).toContain('<a href="/projects/p1/issues" aria-current="page">Core Issues</a>');
    expect(html).toContain('Ship &lt;SSR&gt; &amp; HTML');
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("Initial &lt;script&gt;alert(1)&lt;/script&gt; body");
    expect(html).toContain('<option value="medium" selected>Medium</option>');
    expect(html).toContain('<input type="checkbox" checked>');
    expect(html).toContain("Progressive enhancement");
    expect(html).not.toContain("Hidden project");
    expect(activeKeyedListCount()).toBe(0);

    // 2. Streaming ReadableStream wrapper
    const stream = renderToHtmlStream(
      () => h.p([h.Class("hero")], ["Streamed & ready"]),
      { before: "<!doctype html><body><div id=\"app\" data-uivm-ssr=\"true\">", after: "</div></body>" },
    );
    const reader = stream.getReader();
    let streamed = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      streamed += new TextDecoder().decode(value);
    }
    expect(streamed).toBe(
      '<!doctype html><body><div id="app" data-uivm-ssr="true"><p class="hero">Streamed &amp; ready</p></div></body>',
    );

    // 3. Zero-flash client `hydrate()` atomically replaces SSR HTML without duplicating DOM!
    const container = document.createElement("div");
    container.setAttribute("data-uivm-ssr", "true");
    container.innerHTML = html;
    expect(container.querySelectorAll(".app-shell").length).toBe(1);

    const browserClient = createClient({
      transport: wire.client,
      views: [projectIssues],
      localTables: [route],
    });
    hydrateClient(browserClient, snap);
    const browserRouter = routerDef.createClientRouter(browserClient, {
      adapter: createMemoryUrlAdapter("/projects/p1/issues"),
    });

    const handle = hydrate(container, () => {
      const outlet = h.div([h.Class("outlet")]);
      mountRouterOutlet(outlet, browserRouter);
      return h.div([h.Class("app-shell")], [
        h.a([...routerLink(browserRouter, "issues", { projectId: "p1" })], ["Core Issues"]),
        outlet,
      ]);
    });

    expect(container.hasAttribute("data-uivm-ssr")).toBe(false);
    expect(container.querySelectorAll(".app-shell").length).toBe(1); // Replaced cleanly, NEVER duplicated!
    expect(container.querySelectorAll("[data-id]").length).toBe(2);

    handle.unmount();
    browserRouter.dispose();
    browserClient.dispose();
    server.close();
    expect(activeKeyedListCount()).toBe(0);
  });
});
