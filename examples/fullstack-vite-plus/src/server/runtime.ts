/**
 * Full-stack `@doeixd/uivm/server` + SQLite write-through runtime.
 *
 * Shared cleanly between Vite+ dev middleware (`vite.config.ts`), standalone
 * production server (`src/server/prod.ts`), and automated E2E tests.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createServer,
  createSseTransportHandler,
  dehydrateCut,
  type ConfirmedSnapshot,
  type IvmServer,
  type SseTransportHandler,
} from "@doeixd/uivm/server";
import type { CommentRow, IssueRow, ProjectRow } from "../db/schema.js";
import { openPulseSqlite, type PulseSqliteRepo } from "../db/sqlite.js";
import { pulseDb } from "../shared/tables.js";
import {
  activeProjectView,
  allProjectsView,
  allPulseViews,
  issueDetailView,
  projectIssuesView,
} from "../shared/views.js";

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

export function parseRoutePath(pathname: string): {
  page: "overview" | "issues" | "issueDetail" | "settings";
  projectId: string;
  issueId: string;
} {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const detailMatch = /^\/projects\/([^/]+)\/issues\/([^/]+)$/.exec(clean);
  if (detailMatch) {
    return {
      page: "issueDetail",
      projectId: decodeURIComponent(detailMatch[1]!),
      issueId: decodeURIComponent(detailMatch[2]!),
    };
  }
  const settingsMatch = /^\/projects\/([^/]+)\/settings$/.exec(clean);
  if (settingsMatch) {
    return {
      page: "settings",
      projectId: decodeURIComponent(settingsMatch[1]!),
      issueId: "",
    };
  }
  const issuesMatch = /^\/projects\/([^/]+)(?:\/issues)?$/.exec(clean);
  if (issuesMatch) {
    return {
      page: "issues",
      projectId: decodeURIComponent(issuesMatch[1]!),
      issueId: "",
    };
  }
  return { page: "overview", projectId: "p-core", issueId: "" };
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

  // Sync confirmed server table writes through to SQLite on every successful mutation
  const syncMutationToSqlite = (table: string, op: "insert" | "update" | "delete", key: string) => {
    if (op === "delete") {
      if (table === "projects") repo.deleteProject(key);
      else if (table === "issues") repo.deleteIssue(key);
      else if (table === "comments") repo.deleteComment(key);
      return;
    }
    const confirmed = dehydrateCut(server);
    const rows = confirmed.tables[table] ?? [];
    const row = rows.find((r) => String(r.id) === key);
    if (!row) return;
    if (table === "projects") repo.upsertProject(row as unknown as ProjectRow);
    else if (table === "issues") repo.upsertIssue(row as unknown as IssueRow);
    else if (table === "comments") repo.upsertComment(row as unknown as CommentRow);
  };

  const server = createServer({
    transport: sse.serverTransport,
    views: allPulseViews,
    tables: pulseDb,
    initialData,
    authorize: ({ op, table }) => {
      // Interactive RBAC demo: "member" role cannot delete issues or projects!
      if (currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")) {
        return false;
      }
      return true;
    },
    onEvent: (event) => {
      if (event.type === "mutation" && event.ok) {
        syncMutationToSqlite(event.table, event.op, event.key);
      }
    },
  });

  const mergeSnapshots = (snaps: readonly ConfirmedSnapshot[]): ConfirmedSnapshot => {
    let maxWm = 0n;
    const byTable: Record<string, Map<string, Record<string, unknown>>> = {};
    for (const snap of snaps) {
      const wm = BigInt(snap.watermark);
      if (wm > maxWm) maxWm = wm;
      for (const [tbl, rows] of Object.entries(snap.tables)) {
        let map = byTable[tbl];
        if (!map) byTable[tbl] = map = new Map();
        for (const r of rows) map.set(String(r.id ?? JSON.stringify(r)), r);
      }
    }
    const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
    for (const [tbl, map] of Object.entries(byTable)) tables[tbl] = [...map.values()];
    return { watermark: maxWm.toString(), tables };
  };

  const ssrSnapshotForPath = (pathname: string): ConfirmedSnapshot => {
    const parsed = parseRoutePath(pathname);
    const snaps: ConfirmedSnapshot[] = [dehydrateCut(server, allProjectsView)];
    if (parsed.page === "overview") {
      snaps.push(dehydrateCut(server));
    } else if (parsed.page === "issues" || parsed.page === "settings") {
      snaps.push(
        dehydrateCut(server, activeProjectView, { "route.projectId": [parsed.projectId] }),
        dehydrateCut(server, projectIssuesView, { "route.projectId": [parsed.projectId] }),
      );
    } else if (parsed.page === "issueDetail") {
      snaps.push(
        dehydrateCut(server, activeProjectView, { "route.projectId": [parsed.projectId] }),
        dehydrateCut(server, projectIssuesView, { "route.projectId": [parsed.projectId] }),
        dehydrateCut(server, issueDetailView, { "route.issueId": [parsed.issueId] }),
      );
    }
    return mergeSnapshots(snaps);
  };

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
