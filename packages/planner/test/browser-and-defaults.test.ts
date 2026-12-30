import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyTableDefaults,
  createBrowserClient,
  createDb,
  createId,
  createInMemoryTransport,
  createMemoryUrlAdapter,
  createServer,
  createSseTransportHandler,
  defineSurface,
  defineView,
  eq,
  localSingleton,
  table,
  type ConfirmedSnapshot,
  type EventSourceCtorLike,
  type EventSourceLike,
  type StorageLike,
} from "../src/index.js";
import { createBrowserClient as createBrowserClientFromClientEntry } from "../src/client-entry.js";
import { createFormHandler } from "../src/form.js";
import { defineRoute, defineRouter } from "../src/router.js";

interface Issue {
  readonly id: string;
  readonly key: string;
  readonly projectId: string;
  readonly title: string;
  readonly slug: string;
  readonly author: string;
  readonly priority: "low" | "medium" | "high";
  readonly description: string;
  readonly tags?: readonly string[];
  readonly version: number;
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

describe("1. Context-aware defaults(partial)", () => {
  it("derives default fields from sanitized partial input while preserving caller override precedence", () => {
    const seqByProject = new Map<string, number>();
    let idSeq = 0;
    const seenPartials: Array<Readonly<Partial<Issue>>> = [];

    const issues = table<Issue>("issues", {
      defaultId: () => `iss-${++idSeq}`,
      versionColumn: "version",
      defaults: (partial) => {
        seenPartials.push({ ...partial });
        const prefix = (partial.projectId ?? "GEN").toUpperCase();
        const nextNum = (seqByProject.get(prefix) ?? 0) + 1;
        seqByProject.set(prefix, nextNum);
        return {
          key: `${prefix}-${nextNum}`,
          slug: slugify(partial.title ?? "untitled"),
          author: "Ada",
          priority: "medium",
          description: "",
        };
      },
    });

    // Derived values from partial.projectId and partial.title
    const first = applyTableDefaults(issues, {
      projectId: "core",
      title: "Fix Login Redirect!",
    });
    expect(first).toEqual({
      id: "iss-1",
      key: "CORE-1",
      projectId: "core",
      title: "Fix Login Redirect!",
      slug: "fix-login-redirect",
      author: "Ada",
      priority: "medium",
      description: "",
      version: 1,
    });

    // Explicit caller props override derived defaults
    const second = applyTableDefaults(issues, {
      id: "custom-42",
      projectId: "core",
      title: "Custom Override",
      key: "CUSTOM-99",
      slug: "manual-slug",
      author: "Grace",
      priority: "high",
      version: 5,
    });
    expect(second).toEqual({
      id: "custom-42",
      key: "CUSTOM-99",
      projectId: "core",
      title: "Custom Override",
      slug: "manual-slug",
      author: "Grace",
      priority: "high",
      description: "",
      version: 5,
    });
    expect(idSeq).toBe(1);
    expect(seenPartials).toHaveLength(2);
  });

  it("strips prototype-pollution and $ virtual keys before calling defaults(partial) and from returned defaults", () => {
    let observedKeys: string[] = [];
    const tbl = table<Issue>("issues_safe", {
      defaultId: () => "id-safe",
      defaults: (partial) => {
        observedKeys = Object.keys(partial);
        const poisoned = JSON.parse(
          '{"__proto__":{"fromDefault":true},"constructor":{"bad":1},"prototype":{"bad":2},"$meta":"hidden","author":"Ada"}',
        );
        return poisoned;
      },
    });

    const malicious = JSON.parse(
      '{"__proto__":{"fromCaller":true},"constructor":{"bad":1},"prototype":{"bad":2},"$internal":123,"projectId":"p1","title":"Safe"}',
    );
    const result = applyTableDefaults(tbl, { ...malicious, priority: undefined });

    expect(observedKeys.sort()).toEqual(["projectId", "title"]);
    expect(result).toEqual({
      id: "id-safe",
      projectId: "p1",
      title: "Safe",
      author: "Ada",
    });
    expect(({} as { fromCaller?: boolean; fromDefault?: boolean }).fromCaller).toBeUndefined();
    expect(({} as { fromCaller?: boolean; fromDefault?: boolean }).fromDefault).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(result, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(result, "prototype")).toBe(false);
    expect("$internal" in result).toBe(false);
    expect("$meta" in result).toBe(false);
  });

  it("supports emptyAsUndefined option selectively for keys present in defaults only", () => {
    const issues = table<Issue>("issues_empty", {
      defaultId: () => "iss-empty",
      versionColumn: "version",
      defaults: (partial) => ({
        key: `${(partial.projectId || "GEN").toUpperCase()}-1`,
        author: "Ada",
        priority: "medium",
      }),
    });

    const row = applyTableDefaults(
      issues,
      { projectId: "core", title: "", author: "", priority: "" },
      { emptyAsUndefined: true },
    );

    // `author` and `priority` are in `defaults` -> fall back from "" to defaults
    expect(row.author).toBe("Ada");
    expect(row.priority).toBe("medium");
    // `title` is NOT in `defaults` -> stays "" (never becomes undefined!)
    expect(row.title).toBe("");
    expect(row.key).toBe("CORE-1");
    expect(row.version).toBe(1);
  });

  it("works seamlessly with client.db.<table>.insert using context-aware defaults", async () => {
    const issues = table<Issue>("issues_live", {
      defaultId: createId,
      versionColumn: "version",
      defaults: (partial) => ({
        key: `${(partial.projectId ?? "APP").toUpperCase()}-1`,
        slug: slugify(partial.title ?? "untitled"),
        author: "Ada",
        priority: "medium",
        description: "",
      }),
    });
    const allIssues = defineView({
      name: "allIssuesLive",
      tables: { issues },
      query: (q, t) => q.from({ i: t.issues }),
    });

    const db = createDb({ issues });
    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      tables: db.serverTables,
      views: [allIssues],
    });
    const client = db.createClient({
      transport: wire.client,
      views: [allIssues],
    });

    const mounted = client.mount(allIssues);
    await client.db.issues.insert({ projectId: "eng", title: "Ship Context Defaults" });

    const rows = mounted.values();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toBe("ENG-1");
    expect(rows[0]!.slug).toBe("ship-context-defaults");
    expect(rows[0]!.author).toBe("Ada");

    mounted.dispose();
    client.dispose();
    server.close();
  });
});

describe("2. createFormHandler trimming & empty-string fallback to defaults", () => {
  function setupFormTest(formOptions?: {
    readonly handlerTrim?: boolean;
    readonly handlerEmptyAsUndefined?: boolean;
    readonly entryTrim?: boolean;
    readonly entryEmptyAsUndefined?: boolean;
    readonly customParse?: boolean;
  }) {
    let seq = 0;
    const issues = table<Issue>("issues", {
      defaultId: () => `iss-${++seq}`,
      versionColumn: "version",
      defaults: (partial) => ({
        key: `${(partial.projectId || "GEN").toUpperCase()}-${seq + 1}`,
        slug: slugify(partial.title ?? "untitled"),
        author: "Ada",
        priority: "medium",
        description: "No description",
      }),
      rules: {
        // Notice: directly calls `.trim()` without guarding `undefined`!
        title: (s) => s.trim().length >= 3 || "Title must be at least 3 chars",
        projectId: (s) => s.trim().length > 0 || "Project is required",
      },
    });

    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      tables: [issues],
      views: [],
    });

    const forms = createFormHandler(server, {
      ...(formOptions?.handlerTrim !== undefined ? { trim: formOptions.handlerTrim } : {}),
      ...(formOptions?.handlerEmptyAsUndefined !== undefined
        ? { emptyAsUndefined: formOptions.handlerEmptyAsUndefined }
        : {}),
      forms: {
        issues: {
          table: issues,
          ...(formOptions?.entryTrim !== undefined ? { trim: formOptions.entryTrim } : {}),
          ...(formOptions?.entryEmptyAsUndefined !== undefined
            ? { emptyAsUndefined: formOptions.entryEmptyAsUndefined }
            : {}),
          ...(formOptions?.customParse
            ? {
                parse: (fields) => ({
                  projectId: String(fields.projectId ?? ""),
                  title: String(fields.title ?? ""),
                  author: String(fields.author ?? ""),
                }),
              }
            : {}),
        },
      },
    });

    return { server, forms };
  }

  it("trims string inputs & string array elements and falls back blank optional fields to defaults", async () => {
    const { server, forms } = setupFormTest();

    const body = new URLSearchParams();
    body.set("projectId", "  core  ");
    body.set("title", "  Build Browser Bootstrap  ");
    body.set("author", "   "); // whitespace -> trimmed to "" -> falls back to default "Ada"
    body.set("priority", ""); // "" -> falls back to default "medium"
    body.set("description", "  "); // whitespace -> trimmed to "" -> falls back to default "No description"
    body.append("tags", "  frontend  ");
    body.append("tags", "  ux ");

    const req = new Request("http://uivm.local/api/uivm/form/issues", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body,
    });

    const res = await forms.handle(req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; value: Issue };
    expect(json.ok).toBe(true);
    expect(json.value).toEqual({
      id: "iss-1",
      key: "CORE-1",
      projectId: "core",
      title: "Build Browser Bootstrap",
      slug: "build-browser-bootstrap",
      author: "Ada",
      priority: "medium",
      description: "No description",
      tags: ["frontend", "ux"],
      version: 1,
    });

    server.close();
  });

  it("keeps empty string for required fields without defaults so rules fail cleanly with 400 (never throwing on undefined.trim())", async () => {
    const { server, forms } = setupFormTest();

    const req = new Request("http://uivm.local/api/uivm/form/issues", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        projectId: "core",
        title: "   ", // trimmed to "", no default -> stays "" -> rules.title runs safely!
        author: "", // falls back to "Ada"
      }),
    });

    const res = await forms.handle(req);
    expect(res.status).toBe(400);
    const json = (await res.json()) as {
      ok: boolean;
      error: { _tag: string; message: string; issues: Array<{ path?: string; message: string }> };
    };
    expect(json.ok).toBe(false);
    expect(json.error._tag).toBe("IvmValidationError");
    expect(json.error.issues).toEqual([
      { path: "title", message: "Title must be at least 3 chars" },
    ]);

    server.close();
  });

  it("respects trim: false and emptyAsUndefined: false (with entry-level overriding handler-level)", async () => {
    // 1) Handler-level trim: false preserves whitespace
    {
      const { server, forms } = setupFormTest({ handlerTrim: false });
      const req = new Request("http://uivm.local/api/uivm/form/issues", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          projectId: "core",
          title: "  Keep Spaces  ",
          author: "  ", // not trimmed, so not "" -> stays "  "
        }),
      });
      const res = await forms.handle(req);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; value: Issue };
      expect(json.value.title).toBe("  Keep Spaces  ");
      expect(json.value.author).toBe("  ");
      server.close();
    }

    // 2) Entry-level trim: true overrides handler-level trim: false, while entry emptyAsUndefined: false keeps ""
    {
      const { server, forms } = setupFormTest({
        handlerTrim: false,
        entryTrim: true,
        entryEmptyAsUndefined: false,
      });
      const req = new Request("http://uivm.local/api/uivm/form/issues", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          projectId: "  core ",
          title: "  Trimmed  ",
          author: "   ", // trimmed to "", but emptyAsUndefined: false -> stays ""
        }),
      });
      const res = await forms.handle(req);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; value: Issue };
      expect(json.value.projectId).toBe("core");
      expect(json.value.title).toBe("Trimmed");
      expect(json.value.author).toBe("");
      server.close();
    }

    // 3) Custom parse skips automatic trimming and emptyAsUndefined
    {
      const { server, forms } = setupFormTest({ customParse: true });
      const req = new Request("http://uivm.local/api/uivm/form/issues", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          projectId: "core",
          title: "  Raw Custom  ",
          author: "",
        }),
      });
      const res = await forms.handle(req);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; value: Issue };
      expect(json.value.title).toBe("  Raw Custom  ");
      expect(json.value.author).toBe("");
      server.close();
    }
  });
});

describe("3. One-call Browser Bootstrap: createBrowserClient", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__UIVM_SSR__;
    delete (globalThis as Record<string, unknown>).__CUSTOM_SSR__;
    vi.restoreAllMocks();
  });

  function createFakeSseEnvironment(sseHandler?: ReturnType<typeof createSseTransportHandler>) {
    const openedUrls: string[] = [];
    const postUrls: string[] = [];
    const openSources: Array<{
      url: string;
      closed: boolean;
      emitOpen(): void;
      emitMessage(data: string, lastEventId?: string): void;
      close(): void;
    }> = [];

    const FakeEventSource: EventSourceCtorLike = class FakeES implements EventSourceLike {
      readyState = 0;
      private readonly listeners = new Map<string, Set<(event: any) => void>>();
      private readerCancel?: () => void;

      constructor(url: string) {
        openedUrls.push(url);
        const rec = {
          url,
          closed: false,
          emitOpen: () => {
            if (rec.closed) return;
            this.readyState = 1;
            this.dispatch("open", {});
          },
          emitMessage: (data: string, lastEventId?: string) => {
            if (rec.closed) return;
            this.dispatch("message", { data, lastEventId });
          },
          close: () => {
            this.close();
          },
        };
        openSources.push(rec);

        if (sseHandler) {
          const fullUrl = url.startsWith("http") ? url : `http://uivm.local${url}`;
          const res = sseHandler.GET(new Request(fullUrl, { method: "GET" }));
          this.readyState = 1;
          queueMicrotask(() => {
            if (!rec.closed) this.dispatch("open", {});
          });
          const body = res.body;
          if (body) {
            const reader = body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            this.readerCancel = () => {
              void reader.cancel().catch(() => {});
            };
            const pump = async () => {
              try {
                while (!rec.closed) {
                  const { done, value } = await reader.read();
                  if (done || rec.closed) break;
                  buffer += decoder.decode(value, { stream: true });
                  const blocks = buffer.split("\n\n");
                  buffer = blocks.pop() ?? "";
                  for (const block of blocks) {
                    if (!block.trim() || block.startsWith(":")) continue;
                    let dataLines: string[] = [];
                    let id: string | undefined;
                    for (const line of block.split("\n")) {
                      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
                      else if (line.startsWith("id:")) id = line.slice(3).trim();
                    }
                    if (dataLines.length > 0 && !rec.closed) {
                      this.dispatch("message", {
                        data: dataLines.join("\n"),
                        ...(id !== undefined ? { lastEventId: id } : {}),
                      });
                    }
                  }
                }
              } catch {
                /* closed */
              }
            };
            void pump();
          }
        } else {
          this.readyState = 1;
        }
      }

      private dispatch(type: string, event: any) {
        const set = this.listeners.get(type);
        if (!set) return;
        for (const fn of [...set]) fn(event);
      }

      addEventListener(type: string, listener: (event: any) => void): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(listener);
      }

      removeEventListener(type: string, listener: (event: any) => void): void {
        this.listeners.get(type)?.delete(listener);
      }

      close(): void {
        this.readyState = 2;
        const found = openSources.find((s) => s.url === openedUrls[openedUrls.length - 1] && !s.closed);
        if (found) found.closed = true;
        this.readerCancel?.();
        this.listeners.clear();
      }
    };

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      postUrls.push(url);
      if (sseHandler) {
        const fullUrl = url.startsWith("http") ? url : `http://uivm.local${url}`;
        return await sseHandler.POST(new Request(fullUrl, init));
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    return { FakeEventSource, fakeFetch, openedUrls, postUrls, openSources };
  }

  function createMemoryStorage(): { storage: StorageLike; map: Map<string, string> } {
    const map = new Map<string, string>();
    const storage: StorageLike = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };
    return { storage, map };
  }

  it("is exported from both index and client-entry", () => {
    expect(createBrowserClientFromClientEntry).toBe(createBrowserClient);
  });

  it("wires SSE, offline queue, SSR hydration, router views, setOnline, and dispose end-to-end", async () => {
    interface Task {
      readonly id: string;
      readonly projectId: string;
      readonly title: string;
    }

    const tasks = table<Task>("tasks", { defaultId: createId });
    const route = localSingleton("route", { projectId: "p1" });
    const db = createDb({ tasks, route });

    const projectTasks = defineView({
      name: "browserProjectTasks",
      tables: { tasks, route },
      query: (q, t) =>
        q
          .from({ tasks: t.tasks })
          .innerJoin({ route: t.route }, ({ tasks: row, route: r }) =>
            eq(row.projectId, r.projectId),
          )
          .select(({ tasks: row }) => ({ id: row.id, projectId: row.projectId, title: row.title }))
          .orderBy(({ tasks: row }) => row.id),
    });

    const ProjectSurface = defineSurface({ views: { tasks: projectTasks } }, () => null);
    const routerDef = defineRouter({
      routeTable: route,
      routes: [
        defineRoute({
          id: "project",
          path: "/projects/:projectId",
          surface: ProjectSurface,
        }),
      ],
    });

    const sseHandler = createSseTransportHandler({ heartbeatMs: 0 });
    const server = createServer({
      transport: sseHandler.serverTransport,
      tables: db,
      views: routerDef.views,
      initialData: {
        tasks: [{ id: "t1", projectId: "p1", title: "Server Seeded" }],
      },
    });

    // Place SSR payload on globalThis.__UIVM_SSR__
    const snapshot: ConfirmedSnapshot = {
      watermark: "3",
      tables: {
        tasks: [{ id: "t1", projectId: "p1", title: "Server Seeded" }],
      },
    };
    (globalThis as Record<string, unknown>).__UIVM_SSR__ = {
      snapshot,
      extra: { currentUser: "Ada" },
    };

    const env = createFakeSseEnvironment(sseHandler);
    const { storage, map } = createMemoryStorage();
    const urlAdapter = createMemoryUrlAdapter("/projects/p1");

    const app = createBrowserClient<typeof db.tables, typeof routerDef, { readonly currentUser: string }>(
      db,
      {
        basePath: "/api/custom",
        sse: {
          eventSourceCtor: env.FakeEventSource,
          fetch: env.fakeFetch,
          reconnectOnVisible: false,
        },
        offline: {
          storage,
          storageKey: "test:offline",
          autoDetectOnline: false,
        },
        router: routerDef,
        urlAdapter,
      },
    );

    // 1. SSE URLs derived from basePath (with per-connection connId query param)
    expect(env.openedUrls).toHaveLength(1);
    expect(env.openedUrls[0]).toMatch(/^\/api\/custom\/events\?connId=/);
    expect(app.offline).toBeDefined();
    expect(app.transport).toBe(app.offline);

    // 2. SSR hydrated and consumed automatically
    expect(app.ssr).toEqual({ snapshot, extra: { currentUser: "Ada" } });
    expect((globalThis as Record<string, unknown>).__UIVM_SSR__).toBeUndefined();
    expect(app.client.lastWatermark).toBe(3n);

    // 3. Router auto-created and views auto-derived from routerDef.views
    expect(app.router).toBeDefined();
    expect(app.router.current().id).toBe("project");
    expect(app.router.params().projectId).toBe("p1");
    expect(app.client.db.route.get().projectId).toBe("p1");

    const mounted = app.client.mount(projectTasks);
    // Hydrated data immediately available!
    expect(mounted.values()).toEqual([{ id: "t1", projectId: "p1", title: "Server Seeded" }]);

    // 4. Offline queueing & setOnline(false) -> setOnline(true) replay
    app.setOnline(false);
    const tx = app.client.db.tasks.insert({ id: "t2", projectId: "p1", title: "Queued Offline" });
    expect(app.offline!.queuedCount()).toBe(1);
    expect(map.has("test:offline")).toBe(true);

    app.setOnline(true);
    await tx.settled;

    expect(env.postUrls).toContain("/api/custom/control");
    expect(app.offline!.queuedCount()).toBe(0);
    expect(mounted.values().map((r) => r.id)).toEqual(["t1", "t2"]);

    // 5. Clean idempotent dispose()
    mounted.dispose();
    app.dispose();
    app.dispose(); // idempotent!
    expect(app.sse.status).toBe("closed");
    expect(app.offline!.status).toBe("closed");

    sseHandler.close();
    server.close();
  });

  it("works with minimal defaults (no router, offline: false, hydrate: false, default /api/uivm paths) safely in Node", () => {
    const tasks = table<{ readonly id: string; readonly title: string }>("tasks");
    const db = createDb({ tasks });
    const env = createFakeSseEnvironment();

    (globalThis as Record<string, unknown>).__UIVM_SSR__ = {
      watermark: "1",
      tables: { tasks: [] },
    };

    const app = createBrowserClient(db, {
      sse: {
        eventSourceCtor: env.FakeEventSource,
        fetch: env.fakeFetch,
        reconnectOnVisible: false,
      },
      offline: false,
      hydrate: false,
      cutIdPrefix: "custom-cut",
    });

    expect(env.openedUrls).toHaveLength(1);
    expect(env.openedUrls[0]).toMatch(/^\/api\/uivm\/events\?connId=/);
    expect(app.router).toBeUndefined();
    expect(app.offline).toBeUndefined();
    expect(app.transport).toBe(app.sse);
    expect(app.ssr).toBeUndefined();
    // Global untouched when hydrate: false
    expect((globalThis as Record<string, unknown>).__UIVM_SSR__).toBeDefined();

    // setOnline(true) works safely even when offline is false
    expect(() => app.setOnline(false)).not.toThrow();
    expect(() => app.setOnline(true)).not.toThrow();

    app.dispose();
    expect(app.sse.status).toBe("closed");
  });

  it("supports offline string storageKey and hydrate options object", () => {
    const tasks = table<{ readonly id: string; readonly title: string }>("tasks");
    const db = createDb({ tasks });
    const env = createFakeSseEnvironment();

    const customSnap: ConfirmedSnapshot = {
      watermark: "9",
      tables: { tasks: [{ id: "t9", title: "Custom SSR" }] },
    };
    (globalThis as Record<string, unknown>).__CUSTOM_SSR__ = customSnap;

    const app = createBrowserClient(db, {
      sse: {
        eventSourceCtor: env.FakeEventSource,
        fetch: env.fakeFetch,
        reconnectOnVisible: false,
      },
      offline: "my-app:queue",
      hydrate: { globalKey: "__CUSTOM_SSR__", consume: false },
    });

    expect(app.offline).toBeDefined();
    expect(app.ssr).toEqual({ snapshot: customSnap });
    expect((globalThis as Record<string, unknown>).__CUSTOM_SSR__).toBe(customSnap);

    app.dispose();
  });

  it("infers and merges typed ssrExtra fallback with window SSR payload", () => {
    const tasks = table<{ readonly id: string; readonly title: string }>("tasks");
    const db = createDb({ tasks });
    const env = createFakeSseEnvironment();

    // Case 1: SSR payload overrides default role while preserving other fallback keys
    (globalThis as Record<string, unknown>).__UIVM_SSR__ = {
      snapshot: { watermark: "1", tables: { tasks: [] } },
      extra: { role: "member" as const },
    };
    const app1 = createBrowserClient(db, {
      sse: {
        eventSourceCtor: env.FakeEventSource,
        fetch: env.fakeFetch,
        reconnectOnVisible: false,
      },
      offline: false,
      ssrExtra: { role: "admin" as "admin" | "member", region: "us" },
    });
    expect(app1.ssrExtra).toEqual({ role: "member", region: "us" });
    app1.dispose();

    // Case 2: No window SSR payload -> falls back cleanly to ssrExtra default
    delete (globalThis as Record<string, unknown>).__UIVM_SSR__;
    const app2 = createBrowserClient(db, {
      sse: {
        eventSourceCtor: env.FakeEventSource,
        fetch: env.fakeFetch,
        reconnectOnVisible: false,
      },
      offline: false,
      ssrExtra: { role: "admin" as "admin" | "member", region: "us" },
    });
    expect(app2.ssrExtra).toEqual({ role: "admin", region: "us" });
    app2.dispose();
  });
});
