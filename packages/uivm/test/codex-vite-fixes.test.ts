import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build as viteBuild } from "vite";
import { describe, expect, it, vi } from "vitest";
import {
  uivmVitePlugin,
  type ViteDevServerLike,
  type ViteModuleNodeLike,
} from "../src/vite.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function collectOutputCode(result: Awaited<ReturnType<typeof viteBuild>>): string {
  const outputs = Array.isArray(result) ? result : [result];
  const chunks: string[] = [];
  for (const out of outputs) {
    if ("output" in out) {
      for (const item of out.output) {
        if (item.type === "chunk") {
          chunks.push(item.code);
        }
      }
    }
  }
  return chunks.join("\n");
}

describe("Codex Reviewer 5 Vite Plugin Fixes", () => {
  // --------------------------------------------------------------------------
  // P0-01: enforce: "pre" runs UIVM Solid JSX compiler BEFORE Vite's oxc/esbuild
  // --------------------------------------------------------------------------
  it("P0-01: real vite.build({ write: false }) compiles .tsx for BOTH client and SSR with zero react/jsx-runtime", async () => {
    const dir = createTempDir("uivm-vite-p0-01-");
    try {
      const srcDir = path.join(dir, "src");
      fs.mkdirSync(srcDir, { recursive: true });
      const entryFile = path.join(srcDir, "App.tsx");

      fs.writeFileSync(
        entryFile,
        `
          import { createSignal, Show, For } from "solid-js";

          export interface AppProps {
            readonly initialTitle: string;
            readonly items: readonly string[];
          }

          export function App(props: AppProps) {
            const [count, setCount] = createSignal<number>(1);
            const heading: string = props.initialTitle;
            return (
              <section class="app-root" data-count={count()}>
                <h1>{heading}</h1>
                <Show when={count() > 0}>
                  <button onClick={() => setCount((c) => c + 1)}>
                    {\`Count: \${count()}\`}
                  </button>
                </Show>
                <ul>
                  <For each={props.items}>{(item: string) => <li>{item}</li>}</For>
                </ul>
              </section>
            );
          }
        `,
        "utf8",
      );

      const clientPlugin = uivmVitePlugin({ solid: "uivm" });
      expect(clientPlugin.enforce).toBe("pre");

      // 1. Real Vite client build
      const clientBuild = await viteBuild({
        root: dir,
        logLevel: "silent",
        plugins: [clientPlugin as any],
        build: {
          write: false,
          minify: false,
          lib: {
            entry: entryFile,
            formats: ["es"],
            fileName: "client",
          },
          rollupOptions: {
            external: ["solid-js", "@doeixd/uivm/dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
          },
        },
      });
      const clientCode = collectOutputCode(clientBuild);
      expect(clientCode).not.toContain("react/jsx-runtime");
      expect(clientCode).not.toContain("react/jsx-dev-runtime");
      expect(clientCode).toContain("_$template");
      expect(clientCode).toContain("createComponent");
      expect(clientCode).not.toContain("interface AppProps");

      // 2. Real Vite SSR build
      const ssrPlugin = uivmVitePlugin({ solid: "uivm" });
      const ssrBuild = await viteBuild({
        root: dir,
        logLevel: "silent",
        plugins: [ssrPlugin as any],
        build: {
          write: false,
          minify: false,
          ssr: entryFile,
          rollupOptions: {
            external: ["solid-js", "@doeixd/uivm/dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
          },
        },
      });
      const ssrCode = collectOutputCode(ssrBuild);
      expect(ssrCode).not.toContain("react/jsx-runtime");
      expect(ssrCode).not.toContain("react/jsx-dev-runtime");
      expect(ssrCode).toContain("_$ssr");
      expect(ssrCode).toContain("_$escape");
      expect(ssrCode).not.toContain("_$template");
      expect(ssrCode).not.toContain("interface AppProps");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // --------------------------------------------------------------------------
  // P1-49: Never auto-inject broken empty `import.meta.hot.accept()`
  // --------------------------------------------------------------------------
  it("P1-49: does not auto-inject empty import.meta.hot.accept() on dev client JSX transforms", async () => {
    const plugin = uivmVitePlugin({ solid: "uivm" });
    plugin.configResolved!({ command: "serve", root: "/app", plugins: [] });

    const out = await plugin.transform!(
      `export const Hello = () => <div>Hi</div>;`,
      "/app/src/Hello.tsx",
      { ssr: false },
    );
    expect(out).not.toBeNull();
    expect(out!.code).not.toContain("import.meta.hot.accept");

    const hmrOffPlugin = uivmVitePlugin({ solid: "uivm", solidCompiler: { hmr: false } });
    hmrOffPlugin.configResolved!({ command: "serve", root: "/app", plugins: [] });
    const offOut = await hmrOffPlugin.transform!(
      `export const Hello = () => <div>Hi</div>;`,
      "/app/src/Hello.tsx",
      { ssr: false },
    );
    expect(offOut!.code).not.toContain("import.meta.hot");
  });

  // --------------------------------------------------------------------------
  // P1-50 & P1-51: addWatchFile, multi-env invalidation, and disk-based optimizer discovery
  // --------------------------------------------------------------------------
  it("P1-50/51: registers watch files, invalidates virtual:uivm/plans across all environments, and discovers disk UI files", async () => {
    const dir = createTempDir("uivm-vite-p1-50-");
    try {
      const srcDir = path.join(dir, "src");
      fs.mkdirSync(srcDir, { recursive: true });
      const appFile = path.join(srcDir, "uivm.app.ts");
      const pageFile = path.join(srcDir, "IssuesPage.tsx");

      fs.writeFileSync(
        appFile,
        `
          import { defineDb, table, fragment, includeFragment, view, eq } from "@doeixd/uivm";
          export const issues = table("issues", {
            key: "id",
            fields: {
              id: { type: "string", primaryKey: true },
              title: { type: "string" },
              body: { type: "string" },
            },
          });
          export const comments = table("comments", {
            key: "id",
            fields: {
              id: { type: "string", primaryKey: true },
              issueId: { type: "string" },
              text: { type: "string" },
            },
          });
          export const db = defineDb({ issues, comments });
          export const CommentFrag = fragment(comments, { id: true, issueId: true, text: true });
          export const IssueFrag = fragment(issues, {
            id: true,
            title: true,
            body: true,
            comments: includeFragment(CommentFrag, { on: (i, c) => eq(c.issueId, i.id) }),
          });
          export const IssuesView = view("issues", {
            from: { issues, comments },
            query: (q, t) => q.from({ issues: t.issues }).select(({ issues: i }) => IssueFrag.select(q, i, t)),
          });
        `,
        "utf8",
      );

      fs.writeFileSync(
        pageFile,
        `
          import { For } from "solid-js";
          import { useView } from "@doeixd/uivm/solid";
          import { IssuesView } from "./uivm.app";
          export function IssuesPage() {
            const list = useView(IssuesView);
            return (
              <ul>
                <For each={list.rows()}>
                  {(issue) => <li>{issue.title.length} ({issue.comments.length})</li>}
                </For>
              </ul>
            );
          }
        `,
        "utf8",
      );

      const plugin = uivmVitePlugin({
        solid: "uivm",
        app: appFile,
        optimizer: true,
      });
      plugin.configResolved!({ command: "serve", root: dir, plugins: [] });

      const watched: string[] = [];
      const plansCode = await plugin.load!.call(
        { addWatchFile: (f: string) => watched.push(f) },
        "\0virtual:uivm/plans",
        { ssr: true },
      );
      expect(plansCode).toBeTruthy();

      // P1-50: addWatchFile registered both app & UI page files
      const normWatched = watched.map((w) => w.replace(/\\/g, "/"));
      expect(normWatched.some((w) => w.endsWith("/src/uivm.app.ts"))).toBe(true);
      expect(normWatched.some((w) => w.endsWith("/src/IssuesPage.tsx"))).toBe(true);

      // P1-51: disk discovery extracted UI demands, kept scalar `title` (read via .length), pruned `body`, rewrote `comments`
      expect(plansCode).toContain('"wireProjection":"minimal"');
      expect(plansCode).toContain('"issues":["id","title"]');
      expect(plansCode).toContain('"prunedColumns":{"comments":["text"],"issues":["body"]}');
      expect(plansCode).toContain('"__uivm_relCount_issues_comments"');

      // P1-50: editing a watched UI file invalidates `\0virtual:uivm/plans` across ALL environments!
      const clientPlansMod: ViteModuleNodeLike = { id: "\0virtual:uivm/plans" };
      const ssrPlansMod: ViteModuleNodeLike = { id: "\0virtual:uivm/plans" };
      const invalidateClient = vi.fn();
      const invalidateSsr = vi.fn();

      const fakeServer: ViteDevServerLike = {
        config: { root: dir },
        middlewares: { use: () => {} },
        ssrLoadModule: async () => ({}),
        environments: {
          client: {
            name: "client",
            moduleGraph: {
              getModuleById: (id) => (id === "\0virtual:uivm/plans" ? clientPlansMod : undefined),
              invalidateModule: invalidateClient,
            },
          },
          ssr: {
            name: "ssr",
            moduleGraph: {
              getModuleById: (id) => (id === "\0virtual:uivm/plans" ? ssrPlansMod : undefined),
              invalidateModule: invalidateSsr,
            },
          },
        },
      };
      plugin.configureServer!(fakeServer);
      await plugin.hotUpdate!({ file: pageFile, server: fakeServer });

      expect(invalidateClient).toHaveBeenCalledWith(clientPlansMod);
      expect(invalidateSsr).toHaveBeenCalledWith(ssrPlansMod);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["missing", "oversized"])("disables field pruning when UI sources are %s", async (reason) => {
    const dir = createTempDir("uivm-vite-p1-51b-");
    try {
      const appFile = path.join(dir, "uivm.app.ts");
      fs.writeFileSync(
        appFile,
        `
          import { defineDb, table, fragment, view } from "@doeixd/uivm";
          export const items = table("items", {
            key: "id",
            fields: {
              id: { type: "string", primaryKey: true },
              title: { type: "string" },
              secretDetails: { type: "string" },
            },
          });
          export const db = defineDb({ items });
          export const ItemFrag = fragment(items, { id: true, title: true, secretDetails: true });
          export const ItemsView = view("items", {
            from: { items },
            query: (q, t) => q.from({ items: t.items }).select(({ items: i }) => ItemFrag.select(q, i, t)),
          });
        `,
        "utf8",
      );

      // An oversized consumer makes coverage incomplete even if configuration requests pruning.
      if (reason === "oversized") fs.writeFileSync(path.join(dir, "Large.tsx"), " ".repeat(2 * 1024 * 1024 + 1));
      const plugin = uivmVitePlugin({
        app: appFile,
        optimizer: {
          entry: appFile,
          rootDir: reason === "missing" ? path.join(dir, "missing") : dir,
          enableProjectionPruning: true,
          enableRelCountRewrite: true,
        },
      });
      plugin.configResolved!({ command: "build", root: dir, plugins: [] });

      const plansCode = await plugin.load!("\0virtual:uivm/plans", { ssr: true });
      expect(plansCode).toBeTruthy();
      expect(plansCode).toContain('"wireProjection":"full"');
      expect(plansCode).toContain('"totalPrunedColumns":0');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // --------------------------------------------------------------------------
  // P1-52: Query filtering excludes ?raw, ?url, ?inline, ?worker, etc.
  // --------------------------------------------------------------------------
  it("P1-52: excludes ?raw, ?url, ?inline, ?worker, ?sharedworker, ?wasm, ?init queries from JSX/AOT transform", async () => {
    const plugin = uivmVitePlugin({ solid: "uivm", aotTemplates: true });
    plugin.configResolved!({ command: "serve", root: "/app", plugins: [] });

    const jsxSrc = `export const App = () => <div>Hi</div>;`;
    const hSrc = `import { h } from "@doeixd/uivm/dom"; export const C = () => h.div("Hi");`;

    for (const q of ["?raw", "?url", "?inline", "?worker", "?sharedworker", "?wasm", "?init"]) {
      expect(await plugin.transform!(jsxSrc, `/app/src/App.tsx${q}`)).toBeNull();
      expect(await plugin.transform!(hSrc, `/app/src/Card.ts${q}`)).toBeNull();
    }

    // Standard Vite cache-busting query `?t=123` is STILL compiled
    const normal = await plugin.transform!(jsxSrc, "/app/src/App.tsx?t=12345");
    expect(normal).not.toBeNull();
    expect(normal!.code).toContain("_$template(");
  });

  // --------------------------------------------------------------------------
  // P1-53/54: Compiler diagnostics UIVM401–UIVM403 forwarded via this.warn / this.error
  // --------------------------------------------------------------------------
  it("P1-53/54: forwards UIVM401–UIVM403 compiler diagnostics via this.error / this.warn and honors severity overrides", async () => {
    const buggySrc = `
      export function BuggyPage() {
        const list = useView("issues");
        const snap = list.rows();
        return (
          <ul>
            <span>{snap.length}</span>
            <For each={list.rows()}>{(r) => <li>{r.bogusCol}</li>}</For>
          </ul>
        );
      }
    `;

    // Default severities: UIVM401 -> this.error, UIVM402/UIVM403 -> this.warn
    const plugin = uivmVitePlugin({
      solid: "uivm",
      solidCompiler: { knownViews: { issues: ["id", "title"] } },
    });
    plugin.configResolved!({ command: "build", root: "/app", plugins: [] });

    const warns: any[] = [];
    const errors: any[] = [];
    const hookCtx = {
      warn: (w: any) => warns.push(w),
      error: (e: any): never => {
        errors.push(e);
        throw new Error(typeof e === "string" ? e : e.message);
      },
    };

    await expect(
      plugin.transform!.call(hookCtx, buggySrc, "/app/src/BuggyPage.tsx"),
    ).rejects.toThrow(/UIVM401/);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain("bogusCol");

    // Override UIVM401 to "warn" and UIVM402 to "off" -> succeeds while reporting UIVM401 + UIVM403 via this.warn
    const warnOnlyPlugin = uivmVitePlugin({
      solid: "uivm",
      solidCompiler: { knownViews: { issues: ["id", "title"] } },
      diagnostics: { UIVM401: "warn", UIVM402: "off" },
    });
    warnOnlyPlugin.configResolved!({ command: "build", root: "/app", plugins: [] });

    const warns2: any[] = [];
    const out = await warnOnlyPlugin.transform!.call(
      { warn: (w: any) => warns2.push(w) },
      buggySrc,
      "/app/src/BuggyPage.tsx",
    );
    expect(out).not.toBeNull();
    expect(warns2.some((w) => w.message.includes("UIVM401"))).toBe(true);
    expect(warns2.some((w) => w.message.includes("UIVM403"))).toBe(true);
    expect(warns2.some((w) => w.message.includes("UIVM402"))).toBe(false);
  });
});
