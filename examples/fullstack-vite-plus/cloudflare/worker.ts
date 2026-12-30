/**
 * Cloudflare Worker + Durable Object + Cloudflare D1 backend for the Pulse live demo.
 *
 * - Real Cloudflare D1 SQLite persistence via `@doeixd/uivm/drizzle` (`createD1Persistence`)
 * - Single Durable Object (`PulseRoom`) guarantees 100% consistent HTTP SSE (`/api/uivm/events`)
 *   + control POST (`/api/uivm/control`) routing and real-time multi-tab sync at the edge
 * - Per-clientId artificial delay (`0ms` / `500ms` / `2s`) so one visitor testing slow networks
 *   in Chrome DevTools never slows down other visitors
 */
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
import { pulseRouterDef } from "../src/shared/routes.js";
import { comments, issues, pulseDb } from "../src/shared/tables.js";

type DemoRole = "admin" | "member";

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

const clampDelayMs = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(2000, Math.round(n));
};

const issuesRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `/projects/${encodeURIComponent(String(fields.projectId ?? "p-core").trim() || "p-core")}/issues`;

const issueDetailRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `${issuesRedirect(fields)}/${encodeURIComponent(String(fields.issueId ?? "").trim())}`;

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class PulseRoom {
  private readonly env: Env;
  private ready?: Promise<void>;
  private server!: IvmServer;
  private uivmHandler!: UivmHandler;
  private currentRole: DemoRole = "admin";
  private readonly delayByClient = new Map<string, number>();
  private readonly controlQueueByClient = new Map<string, Promise<unknown>>();

  constructor(_state: unknown, env: Env) {
    this.env = env;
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

    this.server = createServer({
      views: pulseRouterDef.views,
      tables: pulseDb,
      persistence,
      initialData,
      actions: [
        implementAction(switchRoleAction, {
          handler: ({ input }) => {
            this.currentRole = input.role;
            return { role: this.currentRole };
          },
        }),
        implementAction(setApiDelayAction, {
          handler: ({ input }) => ({ delayMs: clampDelayMs(input.delayMs) }),
        }),
      ],
      authorize: ({ op, table }) =>
        !(this.currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")),
    });

    this.uivmHandler = createUivmHandler({
      server: this.server,
      sse: { heartbeatMs: 25_000 },
      cors: true,
      router: pulseRouterDef,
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
          handle: async () => {
            const snap = this.server.inspect();
            return Response.json({
              ok: true,
              backend: "cloudflare-d1",
              role: this.currentRole,
              tables: snap.tables,
              activeCuts: snap.activeCuts.length,
            });
          },
        },
      ],
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      await this.ensureReady();

      if (request.method === "OPTIONS") {
        return (await this.uivmHandler.handle(request)) ?? new Response(null, { status: 204 });
      }

      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname.endsWith("/control")) {
        let clientId = "anon";
        let isSetDelayAction = false;
        try {
          const preview = (await request.clone().json()) as {
            clientId?: string;
            message?: { type?: string; action?: string; input?: { delayMs?: unknown } };
            action?: string;
            name?: string;
            input?: { delayMs?: unknown };
          };
          if (typeof preview.clientId === "string" && preview.clientId) {
            clientId = preview.clientId;
          }
          const msg = preview.message;
          const actionName = msg?.action ?? preview.action ?? preview.name;
          if (actionName === "demo.setApiDelay") {
            isSetDelayAction = true;
            const nextDelay = clampDelayMs(msg?.input?.delayMs ?? preview.input?.delayMs);
            if (nextDelay > 0) this.delayByClient.set(clientId, nextDelay);
            else this.delayByClient.delete(clientId);
          }
        } catch {
          /* ignore malformed preview; baseHandler validates */
        }

        if (isSetDelayAction) {
          return (await this.uivmHandler.handle(request)) ?? new Response("Not Found", { status: 404 });
        }

        const delay = this.delayByClient.get(clientId) ?? 0;
        if (delay > 0) {
          const prev = this.controlQueueByClient.get(clientId) ?? Promise.resolve();
          const task = prev
            .catch(() => {})
            .then(async () => {
              const current = this.delayByClient.get(clientId) ?? 0;
              if (current > 0) await sleep(Math.min(delay, current));
              return (await this.uivmHandler.handle(request)) ?? new Response("Not Found", { status: 404 });
            });
          this.controlQueueByClient.set(clientId, task);
          return task.finally(() => {
            if (this.controlQueueByClient.get(clientId) === task) {
              this.controlQueueByClient.delete(clientId);
            }
          });
        }
      }

      return (await this.uivmHandler.handle(request)) ?? new Response("Not Found", { status: 404 });
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
      return new Response(msg, { status: 500, headers: { "content-type": "text/plain" } });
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
      const msg = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
      return new Response(msg, { status: 500, headers: { "content-type": "text/plain" } });
    }
  },
};
