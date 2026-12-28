/**
 * Full-stack `@doeixd/uivm/server` + SQLite write-through runtime.
 *
 * Shared cleanly between Vite+ dev middleware (`vite.config.ts`), standalone
 * production server (`src/server/prod.ts`), and automated E2E tests.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createFormHandler,
  createServer,
  createSseTransportHandler,
  implementAction,
  type ConfirmedSnapshot,
  type IvmServer,
  type SseTransportHandler,
} from "@doeixd/uivm/server";
import type { CommentRow, IssueRow, ProjectRow } from "../db/schema.js";
import { openPulseSqlite, type PulseSqliteRepo } from "../db/sqlite.js";
import { switchRoleAction } from "../shared/actions.js";
import { pulseDb } from "../shared/tables.js";
import { pulseRouterDef, toPulseRouteState } from "../shared/routes.js";
import { allPulseViews } from "../shared/views.js";
import { issues, comments } from "../shared/tables.js";

export type DemoRole = "admin" | "member";

export interface PulseServerRuntime {
  readonly repo: PulseSqliteRepo;
  readonly server: IvmServer;
  readonly sse: SseTransportHandler;
  getRole(): DemoRole;
  setRole(role: DemoRole): void;
  /** Produce a confirmed-only SSR snapshot tailored to the requested URL path. */
  ssrSnapshotForPath(pathname: string): ConfirmedSnapshot;
  /** Web Standard Request -> Response handler for `/api/uivm/*` routes. */
  handleApiRequest(request: Request): Response | Promise<Response>;
  /** Node `http` middleware adapter for Vite+ dev server & Node `http.createServer`. */
  handleNodeRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  close(): void;
}

export function parseRoutePath(pathname: string) {
  return toPulseRouteState(pulseRouterDef.match(pathname));
}

export function createPulseRuntime(options?: {
  readonly dbPath?: string;
  readonly initialRole?: DemoRole;
}): PulseServerRuntime {
  const repo = openPulseSqlite(options?.dbPath ?? "./data/pulse.db");
  const initialData = repo.loadAll();
  let currentRole: DemoRole = options?.initialRole ?? "admin";

  const sse = createSseTransportHandler({
    heartbeatMs: 25_000,
    cors: true,
  });

  // Transactional write-through persistence into SQLite (runs before broadcast; rolls back memory on SQL errors)
  const server = createServer({
    transport: sse.serverTransport,
    views: allPulseViews,
    tables: pulseDb,
    initialData,
    actions: [
      implementAction(switchRoleAction, {
        handler: ({ input }) => {
          currentRole = input.role;
          return { role: currentRole };
        },
      }),
    ],
    persistence: {
      persist(ops) {
        for (const item of ops) {
          if (item.op === "delete") {
            if (item.table === "projects") repo.deleteProject(item.key);
            else if (item.table === "issues") repo.deleteIssue(item.key);
            else if (item.table === "comments") repo.deleteComment(item.key);
            continue;
          }
          if (!item.row) continue;
          if (item.table === "projects") repo.upsertProject(item.row as unknown as ProjectRow);
          else if (item.table === "issues") repo.upsertIssue(item.row as unknown as IssueRow);
          else if (item.table === "comments") repo.upsertComment(item.row as unknown as CommentRow);
        }
      },
    },
    authorize: ({ op, table }) => {
      // Interactive RBAC demo: "member" role cannot delete issues or projects!
      if (currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")) {
        return false;
      }
      return true;
    },
  });

  const ssrSnapshotForPath = (pathname: string): ConfirmedSnapshot =>
    pulseRouterDef.dehydrate(server, pathname);

  // Progressive-enhancement no-JS HTML form handlers (POST -> validate -> SQLite -> 303 See Other)
  const formHandler = createFormHandler(server, {
    basePath: "/api/uivm/form",
    forms: {
      issue: {
        table: issues,
        parse: (fields) => {
          const projectId = String(fields.projectId ?? "p-core").trim() || "p-core";
          const title = String(fields.title ?? "").trim();
          const rawPrio = String(fields.priority ?? "medium");
          const priority = rawPrio === "low" || rawPrio === "high" ? rawPrio : "medium";
          const prefix = projectId.replace(/^p-/, "").slice(0, 4).toUpperCase() || "ISS";
          const row: IssueRow = {
            id: `i-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            projectId,
            key: `${prefix}-${100 + Math.floor(Math.random() * 900)}`,
            title,
            description: "Created via progressive-enhancement HTML form.",
            status: "backlog",
            priority,
            assignee: "Ada",
            done: false,
            createdAt: new Date().toISOString(),
          };
          return row;
        },
        redirectTo: (_res, fields) => {
          const projectId = String(fields.projectId ?? "p-core").trim() || "p-core";
          return `/projects/${encodeURIComponent(projectId)}/issues`;
        },
        onError: (_err, fields) => {
          const projectId = String(fields.projectId ?? "p-core").trim() || "p-core";
          return new Response(null, {
            status: 303,
            headers: { location: `/projects/${encodeURIComponent(projectId)}/issues` },
          });
        },
      },
      comment: {
        table: comments,
        parse: (fields) => {
          const issueId = String(fields.issueId ?? "").trim();
          const author = String(fields.author ?? "Ada").trim() || "Ada";
          const body = String(fields.body ?? "").trim();
          const row: CommentRow = {
            id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            issueId,
            author,
            body,
            createdAt: new Date().toISOString(),
          };
          return row;
        },
        redirectTo: (_res, fields) => {
          const projectId = String(fields.projectId ?? "p-core").trim() || "p-core";
          const issueId = String(fields.issueId ?? "").trim();
          return `/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}`;
        },
        onError: (_err, fields) => {
          const projectId = String(fields.projectId ?? "p-core").trim() || "p-core";
          const issueId = String(fields.issueId ?? "").trim();
          return new Response(null, {
            status: 303,
            headers: {
              location: `/projects/${encodeURIComponent(projectId)}/issues/${encodeURIComponent(issueId)}`,
            },
          });
        },
      },
    },
  });

  const apiCorsHeaders = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, last-event-id",
  };

  const handleApiRequest = async (request: Request): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: apiCorsHeaders });
    }
    if (url.pathname === "/api/uivm/events") {
      return sse.handle(request);
    }
    if (url.pathname === "/api/uivm/control") {
      return sse.handle(request);
    }
    if (url.pathname === "/api/uivm/ssr") {
      const targetPath = url.searchParams.get("path") ?? "/";
      const snap = ssrSnapshotForPath(targetPath);
      return new Response(JSON.stringify({ snapshot: snap, role: currentRole, sqlite: repo.counts() }), {
        status: 200,
        headers: { "content-type": "application/json", ...apiCorsHeaders },
      });
    }
    if (url.pathname === "/api/uivm/role") {
      if (request.method === "POST") {
        try {
          const body = (await request.json()) as { role?: unknown };
          if (body.role === "admin" || body.role === "member") {
            currentRole = body.role;
          }
        } catch {
          return new Response(JSON.stringify({ ok: false }), {
            status: 400,
            headers: { "content-type": "application/json", ...apiCorsHeaders },
          });
        }
      }
      return new Response(JSON.stringify({ role: currentRole, sqlite: repo.counts() }), {
        status: 200,
        headers: { "content-type": "application/json", ...apiCorsHeaders },
      });
    }
    if (formHandler.matches(request)) {
      return formHandler.handle(request);
    }
    return new Response("Not found", { status: 404, headers: apiCorsHeaders });
  };

  const handleNodeRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/api/uivm/")) return false;

    const fullUrl = `http://${req.headers.host ?? "localhost"}${rawUrl}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }

    const abort = new AbortController();
    req.on("close", () => abort.abort());

    let body: string | undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      body = Buffer.concat(chunks).toString("utf8");
    }

    const webReq = new Request(fullUrl, {
      method: req.method ?? "GET",
      headers,
      signal: abort.signal,
      ...(body !== undefined ? { body } : {}),
    });

    const webRes = await handleApiRequest(webReq);
    res.statusCode = webRes.status;
    webRes.headers.forEach((value, key) => res.setHeader(key, value));
    if (webRes.headers.get("content-type")?.includes("text/event-stream")) {
      res.flushHeaders();
    }

    if (!webRes.body) {
      res.end();
      return true;
    }

    const reader = webRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.writableEnded) res.write(value);
      }
    } catch {
      /* client disconnected */
    } finally {
      if (!res.writableEnded) res.end();
    }
    return true;
  };

  return {
    repo,
    server,
    sse,
    getRole: () => currentRole,
    setRole: (role) => {
      currentRole = role;
    },
    ssrSnapshotForPath,
    handleApiRequest,
    handleNodeRequest,
    close() {
      server.close();
      sse.close();
      repo.close();
    },
  };
}
