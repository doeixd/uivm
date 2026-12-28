/**
 * Full-stack `@doeixd/uivm/server` + `@doeixd/uivm/ssr` + SQLite runtime.
 *
 * Shared cleanly between Vite+ dev server (`src/server/dev-entry.ts`),
 * standalone production server (`src/server/prod.ts`), and automated E2E tests.
 */
import {
  createServer,
  createUivmHandler,
  implementAction,
  type IvmServer,
  type UivmHandler,
} from "@doeixd/uivm/server";
import { createSsrRenderer, type SsrRenderer } from "@doeixd/uivm/ssr";
import { openPulseSqlite, type PulseSqliteRepo } from "../db/sqlite.js";
import { switchRoleAction } from "../shared/actions.js";
import { pulseRouterDef } from "../shared/routes.js";
import { comments, issues, pulseDb } from "../shared/tables.js";
import { createPulseApp } from "../client/App.js";
import {
  pulseClientRouterDef,
  type AppControls,
  type PulseRouter,
} from "../client/router.js";

export type DemoRole = "admin" | "member";
export interface PulseSsrExtra {
  readonly role?: DemoRole;
}

export interface PulseServerRuntime {
  readonly repo: PulseSqliteRepo;
  readonly server: IvmServer;
  readonly handler: UivmHandler;
  readonly ssr: SsrRenderer<PulseSsrExtra>;
  getRole(): DemoRole;
  setRole(role: DemoRole): void;
  close(): void;
}

const NOOP_CONTROLS: AppControls = {
  setOnline() {},
  async setRole() {},
};

const issuesRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `/projects/${encodeURIComponent(String(fields.projectId ?? "p-core").trim() || "p-core")}/issues`;

const issueDetailRedirect = (fields: Readonly<Record<string, string | readonly string[]>>) =>
  `${issuesRedirect(fields)}/${encodeURIComponent(String(fields.issueId ?? "").trim())}`;

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });

export function createPulseRuntime(options?: {
  readonly dbPath?: string;
  readonly initialRole?: DemoRole;
  readonly templateHtml?: string;
}): PulseServerRuntime {
  const repo = openPulseSqlite(options?.dbPath ?? "./data/pulse.db");
  let currentRole: DemoRole = options?.initialRole ?? "admin";

  const server = createServer({
    views: pulseRouterDef.views,
    tables: pulseDb,
    persistence: repo.persistence,
    initialData: repo.persistence.loadInitial(),
    actions: [
      implementAction(switchRoleAction, {
        handler: ({ input }) => {
          currentRole = input.role;
          return { role: currentRole };
        },
      }),
    ],
    authorize: ({ op, table }) =>
      !(currentRole === "member" && op === "delete" && (table === "issues" || table === "projects")),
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
      if (extra?.role) client.db.runtime.set({ role: extra.role });
    },
  });

  const handler = createUivmHandler({
    server,
    sse: { heartbeatMs: 25_000 },
    cors: true,
    router: pulseRouterDef,
    forms: {
      issue: {
        table: issues,
        parse: (fields) => {
          const projectId = String(fields.projectId ?? "p-core").trim() || "p-core";
          const rawPrio = String(fields.priority ?? "medium");
          const priority = rawPrio === "low" || rawPrio === "high" ? rawPrio : "medium";
          const prefix = projectId.replace(/^p-/, "").slice(0, 4).toUpperCase() || "ISS";
          return {
            projectId,
            key: `${prefix}-${100 + Math.floor(Math.random() * 900)}`,
            title: String(fields.title ?? "").trim(),
            description: "Created via progressive-enhancement HTML form.",
            priority,
          };
        },
        redirectTo: (_res, fields) => issuesRedirect(fields),
        onError: (_err, fields) => seeOther(issuesRedirect(fields)),
      },
      comment: {
        table: comments,
        parse: (fields) => ({
          issueId: String(fields.issueId ?? "").trim(),
          author: String(fields.author ?? "Ada").trim() || "Ada",
          body: String(fields.body ?? "").trim(),
        }),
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
              if (body.role === "admin" || body.role === "member") currentRole = body.role;
            } catch {
              return Response.json({ ok: false }, { status: 400 });
            }
          }
          return Response.json({ role: currentRole, sqlite: repo.counts() });
        },
      },
    ],
    ...(options?.templateHtml
      ? {
          ssr: (req, { server: srv, session }) =>
            ssr.toResponse(srv, req, options.templateHtml!, {
              session,
              extra: { role: currentRole },
              stream: true,
            }),
        }
      : {}),
  });

  return {
    repo,
    server,
    handler,
    ssr,
    getRole: () => currentRole,
    setRole: (role) => {
      currentRole = role;
    },
    close() {
      handler.close();
      server.close();
      repo.close();
    },
  };
}
