/**
 * Cloudflare Worker + Durable Object + Cloudflare D1 backend for the Pulse live demo.
 *
 * - Real Cloudflare D1 SQLite persistence via `@doeixd/uivm/drizzle` (`createD1Persistence`)
 * - Single Durable Object (`PulseRoom`) guarantees 100% consistent HTTP SSE (`/api/uivm/events`)
 *   + control POST (`/api/uivm/control`) routing and real-time multi-tab sync at the edge
 * - Per-clientId RBAC role & artificial delay (`0ms` / `500ms` / `2s`) via `@doeixd/uivm/pipeline`
 *   with bounded LRU + TTL isolation and arrival-deadline FIFO scheduling so one visitor never
 *   degrades another
 */
import {
  type LatencyController,
} from "@doeixd/uivm/pipeline";
import {
  createServer,
  createUivmHandler,
  implementAction,
  type IvmServer,
  type UivmHandler,
} from "@doeixd/uivm/server";
import { createD1Persistence, type D1DatabaseLike } from "@doeixd/uivm/drizzle";
import { commentsTable, issuesTable, projectsTable } from "../src/db/schema.js";
import { SEED_COMMENTS, SEED_ISSUES, SEED_PROJECTS } from "../src/db/solid-seed.js";
import { setApiDelayAction, switchRoleAction } from "../src/shared/actions.js";
import {
  clampPulseDelayMs,
  createPulseLatency,
  pulseControlDelay,
} from "../src/shared/latency.js";
import { pulseRouterDef } from "../src/shared/routes.js";
import { comments, issues, pulseDb } from "../src/shared/tables.js";
import { issueBodyView, issueDiscussionView, projectIssueDetailsView } from "../src/shared/views.js";
import { createRouteResumeServer } from "@doeixd/uivm/pipeline";
import { issueBundle, resumableViews } from "../src/shared/issue-bundle.js";

export type DemoRole = "admin" | "member";

interface DurableObjectIdLike {
  toString(): string;
}

interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface Env {
  readonly DB: D1DatabaseLike;
  readonly PULSE_ROOM: DurableObjectNamespaceLike;
}

import {
  CLIENT_STATE_TTL_MS, MAX_CLIENT_STATE_ENTRIES, MAX_QUEUED_CONTROLS_PER_CLIENT,
  ExpiringClientMap, extractClientId, sessionClientIdOf,
} from "../src/shared/demo-session.js";
export { ExpiringClientMap };

const issuesRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `/projects/${encodeURIComponent(String(fields.projectId ?? "p-core").trim() || "p-core")}/issues`;

const issueDetailRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `${issuesRedirect(fields)}/${encodeURIComponent(String(fields.issueId ?? "").trim())}`;

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });

function sanitizeErrorResponse(scope: string, err: unknown): Response {
  console.error(`[${scope}] unhandled error`, {
    name: err instanceof Error ? err.name : typeof err,
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  return Response.json(
    { ok: false, error: "Internal server error" },
    { status: 500 },
  );
}

export class PulseRoom {
  private readonly env: Env;
  private ready?: Promise<void>;
  private server!: IvmServer;
  private uivmHandler!: UivmHandler;
  private readonly roleByClient: ExpiringClientMap<DemoRole>;
  private readonly latency: LatencyController;

  constructor(
    _state: unknown,
    env: Env,
    options?: {
      readonly maxClientStateEntries?: number;
      readonly clientStateTtlMs?: number;
    },
  ) {
    this.env = env;
    const maxEntries = options?.maxClientStateEntries ?? MAX_CLIENT_STATE_ENTRIES;
    const ttlMs = options?.clientStateTtlMs ?? CLIENT_STATE_TTL_MS;
    this.roleByClient = new ExpiringClientMap<DemoRole>(maxEntries, ttlMs);
    this.latency = createPulseLatency({
      maxLanes: maxEntries,
      idleTtlMs: ttlMs,
      maxPendingPerLane: MAX_QUEUED_CONTROLS_PER_CLIENT,
    });
  }

  private getRoleForClient(clientId: string): DemoRole {
    return this.roleByClient.get(clientId) ?? "admin";
  }

  private setRoleForClient(clientId: string, role: DemoRole): void {
    if (role === "admin") {
      this.roleByClient.delete(clientId);
    } else {
      this.roleByClient.set(clientId, role);
    }
  }

  close(): void {
    this.latency.close();
    this.uivmHandler?.close();
    this.server?.close();
  }

  private ensureReady(): Promise<void> {
    if (!this.ready) {
      this.ready = this.init().catch((err) => {
        this.ready = undefined;
        throw err;
      });
    }
    return this.ready;
  }

  private async init(): Promise<void> {
    const persistence = createD1Persistence(this.env.DB, {
      projects: projectsTable,
      issues: issuesTable,
      comments: commentsTable,
    });

    await persistence.migrate();
    await persistence.seedIfEmpty({
      projects: SEED_PROJECTS,
      issues: SEED_ISSUES,
      comments: SEED_COMMENTS,
    });
    const initialData = await persistence.loadInitial();

    // All tables are fully hydrated in memory via `loadInitial()` above — pass ONLY
    // `persist` (NOT `loadSubset`) so cuts never trigger redundant full D1 table scans!
    this.server = createServer({
      views: [...pulseRouterDef.views, projectIssueDetailsView, issueBodyView, issueDiscussionView],
      bundles: [issueBundle],
      routeResume: createRouteResumeServer({ views: resumableViews }),
      tables: pulseDb,
      persistence: { persist: (ops) => persistence.persist(ops) },
      initialData,
      scheduler: {
        maxBackgroundQueries: 8,
        maxBackgroundQueriesPerClient: 2,
        maxBackgroundBytesPerSecond: 512 * 1024,
      },
      actions: [
        implementAction(switchRoleAction, {
          handler: ({ input, session }) => {
            const clientId = sessionClientIdOf(session);
            this.setRoleForClient(clientId, input.role);
            return { role: this.getRoleForClient(clientId) };
          },
        }),
        implementAction(setApiDelayAction, {
          handler: ({ input, session }) => {
            const clientId = sessionClientIdOf(session);
            const delayMs = this.latency.set(clampPulseDelayMs(input.delayMs), clientId);
            return { delayMs };
          },
        }),
      ],
      authorize: ({ op, table, session }) => {
        const role = this.getRoleForClient(sessionClientIdOf(session));
        return !(role === "member" && op === "delete" && (table === "issues" || table === "projects"));
      },
    });

    const corsConfig = {
      origin: "*",
      allowHeaders: ["x-pulse-client-id"],
    } as const;

    this.uivmHandler = createUivmHandler({
      server: this.server,
      cors: corsConfig,
      router: pulseRouterDef,
      getSession: (req) => ({ clientId: extractClientId(req, new URL(req.url)) }),
      sse: {
        heartbeatMs: 25_000,
        getSession: (req, messages) => ({
          clientId: extractClientId(req, new URL(req.url), messages),
        }),
        control: [pulseControlDelay(this.latency)],
      },
      forms: {
        issue: {
          table: issues,
          redirectTo: (_res, fields) => issuesRedirect(fields),
          onError: (_err, fields) => seeOther(issuesRedirect(fields)),
        },
        comment: {
          table: comments,
          redirectTo: (_res, fields) => issueDetailRedirect(fields),
          onError: (_err, fields) => seeOther(issueDetailRedirect(fields)),
        },
      },
      routes: [
        {
          method: "GET",
          path: /^\/api\/(?:uivm|pulse)\/health$/,
          handle: async (req) => {
            const snap = this.server.inspect();
            const cid = extractClientId(req, new URL(req.url));
            return Response.json({
              ok: true,
              backend: "cloudflare-d1",
              role: this.getRoleForClient(cid),
              tables: snap.tables,
              activeCuts: snap.activeCuts.length,
            });
          },
        },
        {
          method: ["GET", "POST"],
          path: /^\/api\/(?:uivm|pulse)\/role$/,
          handle: async (req) => {
            const cid = extractClientId(req, new URL(req.url));
            if (req.method === "POST") {
              try {
                const body = (await req.json()) as { role?: unknown };
                if (body.role === "admin" || body.role === "member") {
                  this.setRoleForClient(cid, body.role);
                }
              } catch {
                return Response.json({ ok: false }, { status: 400 });
              }
            }
            return Response.json({
              role: this.getRoleForClient(cid),
              apiDelayMs: this.latency.get(cid),
            });
          },
        },
        {
          method: ["GET", "POST"],
          path: /^\/api\/(?:uivm|pulse)\/delay$/,
          handle: async (req) => {
            const cid = extractClientId(req, new URL(req.url));
            if (req.method === "POST") {
              try {
                const body = (await req.json()) as { delayMs?: unknown };
                this.latency.set(clampPulseDelayMs(body.delayMs), cid);
              } catch {
                return Response.json({ ok: false }, { status: 400 });
              }
            }
            return Response.json({ delayMs: this.latency.get(cid) });
          },
        },
      ],
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      await this.ensureReady();
      return (await this.uivmHandler.handle(request)) ?? new Response("Not Found", { status: 404 });
    } catch (err) {
      return sanitizeErrorResponse("PulseRoom", err);
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const id = env.PULSE_ROOM.idFromName("pulse-demo-v2");
      const stub = env.PULSE_ROOM.get(id);
      return await stub.fetch(request);
    } catch (err) {
      return sanitizeErrorResponse("PulseWorker", err);
    }
  },
};
