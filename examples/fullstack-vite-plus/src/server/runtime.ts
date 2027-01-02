/**
 * Full-stack `@doeixd/uivm/server` + `@doeixd/uivm/ssr` + SQLite runtime.
 *
 * Shared cleanly between Vite+ dev server (`src/server/dev-entry.ts`),
 * standalone production server (`src/server/prod.ts`), and automated E2E tests.
 */
import {
  LatencyOverflowError,
  type RouteMiddleware,
} from "@doeixd/uivm/pipeline";
import {
  createServer,
  createUivmHandler,
  implementAction,
  type IvmServer,
  type UivmHandler,
} from "@doeixd/uivm/server";
import { createSsrRenderer, type SsrRenderer } from "@doeixd/uivm/ssr";
import { openPulseSqlite, type PulseSqliteRepo } from "../db/sqlite.js";
import { setApiDelayAction, switchRoleAction } from "../shared/actions.js";
import {
  clampPulseDelayMs,
  createPulseLatency,
  pulseControlDelay,
} from "../shared/latency.js";
import { ExpiringClientMap, extractClientId, sessionClientIdOf } from "../shared/demo-session.js";
import { pulseRouterDef } from "../shared/routes.js";
import { comments, issues, pulseDb } from "../shared/tables.js";
import { issueBodyView, issueDiscussionView, projectIssueDetailsView } from "../shared/views.js";
import { createRouteResumeServer } from "@doeixd/uivm/pipeline";
import { issueBundle, resumableViews } from "../shared/issue-bundle.js";
import { createPulseApp } from "../client/App.js";
import {
  pulseClientRouterDef,
  type AppControls,
  type PulseRouter,
} from "../client/router.js";

export type DemoRole = "admin" | "member";
export interface PulseSsrExtra {
  readonly role?: DemoRole;
  readonly apiDelayMs?: number;
}

export interface PulseServerRuntime {
  readonly repo: PulseSqliteRepo;
  readonly server: IvmServer;
  readonly handler: UivmHandler;
  readonly ssr: SsrRenderer<PulseSsrExtra>;
  getRole(): DemoRole;
  setRole(role: DemoRole): void;
  getDelayMs(): number;
  setDelayMs(ms: number): void;
  close(): void;
}

const NOOP_CONTROLS: AppControls = {
  setOnline() {},
  async setRole() {},
  async setApiDelay() {},
};

const issuesRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `/projects/${encodeURIComponent(String(fields.projectId ?? "p-core").trim() || "p-core")}/issues`;

const issueDetailRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `${issuesRedirect(fields)}/${encodeURIComponent(String(fields.issueId ?? "").trim())}`;

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });

export function createPulseRuntime(options?: {
  readonly dbPath?: string;
  readonly initialRole?: DemoRole;
  readonly initialDelayMs?: number;
}): PulseServerRuntime {
  const repo = openPulseSqlite(options?.dbPath ?? "./data/pulse.db");
  let currentRole: DemoRole = options?.initialRole ?? "admin";
  const roles = new ExpiringClientMap<DemoRole>();
  const roleFor = (id: string) => id === "anon" ? currentRole : roles.get(id) ?? options?.initialRole ?? "admin";
  const setRole = (id: string, role: DemoRole) => {
    if (id === "anon") currentRole = role;
    else roles.set(id, role);
  };
  const clientId = (req: Request) => extractClientId(req, new URL(req.url));
  const latency = createPulseLatency({
    defaultDelayMs: clampPulseDelayMs(options?.initialDelayMs ?? 0),
  });

  const server = createServer({
    views: [...pulseRouterDef.views, projectIssueDetailsView, issueBodyView, issueDiscussionView],
    bundles: [issueBundle],
    routeResume: createRouteResumeServer({ views: resumableViews }),
    tables: pulseDb,
    persistence: { persist: (ops) => repo.persistence.persist(ops) },
    initialData: repo.persistence.loadInitial(),
    scheduler: {
      maxBackgroundQueries: 8,
      maxBackgroundQueriesPerClient: 2,
      maxBackgroundBytesPerSecond: 512 * 1024,
    },
    actions: [
      implementAction(switchRoleAction, {
        handler: ({ input, session }) => {
          setRole(sessionClientIdOf(session), input.role);
          return { role: input.role };
        },
      }),
      implementAction(setApiDelayAction, {
        handler: ({ input, session }) => ({
          delayMs: latency.set(clampPulseDelayMs(input.delayMs), sessionClientIdOf(session)),
        }),
      }),
    ],
    authorize: ({ op, table, session }) =>
      !(roleFor(sessionClientIdOf(session)) === "member" && op === "delete" && (table === "issues" || table === "projects")),
  });

  const ssr = createSsrRenderer<
    ReturnType<typeof pulseDb.createClient>,
    PulseRouter,
    PulseSsrExtra
  >({
    db: pulseDb,
    router: pulseClientRouterDef,
    renderApp: ({ client, router }) => createPulseApp(client, router, NOOP_CONTROLS),
    onClient: ({ client, extra }) => {
      client.db.runtime.set({
        ...(extra?.role ? { role: extra.role } : {}),
        ...(typeof extra?.apiDelayMs === "number" ? { apiDelayMs: extra.apiDelayMs } : {}),
      });
    },
  });

  const delayRouteMiddleware: RouteMiddleware = async (ctx, next) => {
    if (ctx.kind !== "ssr" && ctx.kind !== "form") {
      return next();
    }
    try {
      return await latency.schedule(() => next(), { signal: ctx.request.signal, lane: clientId(ctx.request) });
    } catch (err) {
      if (err instanceof LatencyOverflowError) {
        return Response.json(
          { ok: false, error: err.reason === "lane" ? "Too many queued requests" : "Service unavailable" },
          { status: err.reason === "lane" ? 429 : 503 },
        );
      }
      if (ctx.request.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        return new Response(null, { status: 499 });
      }
      throw err;
    }
  };

  const baseHandler = createUivmHandler({
    server,
    getSession: req => ({ clientId: clientId(req) }),
    sse: {
      heartbeatMs: 25_000,
      control: [pulseControlDelay(latency)],
    },
    routeMiddleware: [delayRouteMiddleware],
    cors: { origin: "*", allowHeaders: ["x-pulse-client-id"] },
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
        method: ["GET", "POST"],
        path: /^\/api\/(?:uivm|pulse)\/role$/,
        handle: async (req) => {
          if (req.method === "POST") {
            try {
              const body = (await req.json()) as { role?: unknown };
              if (body.role === "admin" || body.role === "member") setRole(clientId(req), body.role);
            } catch {
              return Response.json({ ok: false }, { status: 400 });
            }
          }
          return Response.json({
            role: roleFor(clientId(req)),
            apiDelayMs: latency.get(clientId(req)),
            sqlite: repo.counts(),
          });
        },
      },
      {
        method: ["GET", "POST"],
        path: /^\/api\/(?:uivm|pulse)\/delay$/,
        handle: async (req) => {
          if (req.method === "POST") {
            try {
              const body = (await req.json()) as { delayMs?: unknown };
              latency.set(clampPulseDelayMs(body.delayMs), clientId(req));
            } catch {
              return Response.json({ ok: false }, { status: 400 });
            }
          }
          return Response.json({ delayMs: latency.get(clientId(req)) });
        },
      },
    ],
  });

  const handler: UivmHandler = {
    ...baseHandler,
    close() {
      latency.close();
      baseHandler.close();
    },
  };

  return {
    repo,
    server,
    handler,
    ssr,
    getRole: () => currentRole,
    setRole: (role) => {
      currentRole = role;
    },
    getDelayMs: () => latency.get("anon"),
    setDelayMs: (ms) => {
      latency.set(clampPulseDelayMs(ms), "anon");
    },
    close() {
      handler.close();
      server.close();
      repo.close();
    },
  };
}
