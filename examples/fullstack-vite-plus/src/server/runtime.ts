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
import { setApiDelayAction, switchRoleAction } from "../shared/actions.js";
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

export function createPulseRuntime(options?: {
  readonly dbPath?: string;
  readonly initialRole?: DemoRole;
  readonly initialDelayMs?: number;
}): PulseServerRuntime {
  const repo = openPulseSqlite(options?.dbPath ?? "./data/pulse.db");
  let currentRole: DemoRole = options?.initialRole ?? "admin";
  let currentDelayMs = clampDelayMs(options?.initialDelayMs ?? 0);

  interface DelayWaiter {
    readonly startedAt: number;
    readonly initialDelay: number;
    timer: ReturnType<typeof setTimeout> | undefined;
    readonly resolve: () => void;
  }
  const activeWaiters = new Set<DelayWaiter>();

  const scheduleWaiter = (w: DelayWaiter) => {
    if (w.timer !== undefined) {
      clearTimeout(w.timer);
      w.timer = undefined;
    }
    const effectiveDelay = Math.min(w.initialDelay, currentDelayMs);
    const remaining = w.startedAt + effectiveDelay - Date.now();
    if (remaining <= 0) {
      activeWaiters.delete(w);
      w.resolve();
      return;
    }
    w.timer = setTimeout(() => {
      w.timer = undefined;
      activeWaiters.delete(w);
      w.resolve();
    }, remaining);
  };

  const waitWithReclamp = (startedAt: number, initialDelay: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const w: DelayWaiter = { startedAt, initialDelay, timer: undefined, resolve };
      activeWaiters.add(w);
      scheduleWaiter(w);
    });

  const reclampWaiters = () => {
    for (const w of [...activeWaiters]) scheduleWaiter(w);
  };

  const clearAllWaiters = () => {
    for (const w of [...activeWaiters]) {
      if (w.timer !== undefined) clearTimeout(w.timer);
      activeWaiters.delete(w);
      w.resolve();
    }
  };

  const updateDelayMs = (value: unknown): number => {
    currentDelayMs = clampDelayMs(value);
    reclampWaiters();
    return currentDelayMs;
  };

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
      implementAction(setApiDelayAction, {
        handler: ({ input }) => {
          return { delayMs: updateDelayMs(input.delayMs) };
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
      client.db.runtime.set({
        ...(extra?.role ? { role: extra.role } : {}),
        ...(typeof extra?.apiDelayMs === "number" ? { apiDelayMs: extra.apiDelayMs } : {}),
      });
    },
  });

  const baseHandler = createUivmHandler({
    server,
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
          return Response.json({ role: currentRole, apiDelayMs: currentDelayMs, sqlite: repo.counts() });
        },
      },
      {
        method: ["GET", "POST"],
        path: /^\/api\/(?:uivm|pulse)\/delay$/,
        handle: async (req) => {
          if (req.method === "POST") {
            try {
              const body = (await req.json()) as { delayMs?: unknown };
              updateDelayMs(body.delayMs);
            } catch {
              return Response.json({ ok: false }, { status: 400 });
            }
          }
          return Response.json({ delayMs: currentDelayMs });
        },
      },
    ],
  });

  // Wrap handler to inject configurable artificial API latency on control, SSR, and form calls
  // (skipping `demo.setApiDelay` itself so turning latency off is always instantaneous).
  // Delayed `/control` requests are serialized through a FIFO promise chain so newer or
  // lower-latency requests can never overtake earlier in-flight control requests.
  let controlChain: Promise<void> = Promise.resolve();
  let pendingDelayedControls = 0;

  const handler: UivmHandler = {
    ...baseHandler,
    async handle(req: Request): Promise<Response> {
      if (req.method !== "OPTIONS") {
        const url = new URL(req.url, "http://localhost");
        const pathname = url.pathname;
        const isControlPost = pathname.endsWith("/control") && req.method === "POST";
        if (isControlPost && (currentDelayMs > 0 || pendingDelayedControls > 0)) {
          let skipDelay = false;
          try {
            const preview = (await req.clone().json()) as {
              readonly type?: string;
              readonly name?: string;
              readonly action?: string;
            };
            if (preview?.name === "demo.setApiDelay" || preview?.action === "demo.setApiDelay") {
              skipDelay = true;
            }
          } catch {
            /* ignore malformed body; baseHandler will validate */
          }
          if (!skipDelay) {
            const enqueuedAt = Date.now();
            const targetDelay = currentDelayMs;
            pendingDelayedControls += 1;
            const prev = controlChain;
            let release!: () => void;
            controlChain = new Promise<void>((r) => {
              release = r;
            });
            try {
              await prev;
              const effectiveDelay = Math.min(targetDelay, currentDelayMs);
              if (enqueuedAt + effectiveDelay - Date.now() > 0) {
                await waitWithReclamp(enqueuedAt, targetDelay);
              }
              return await baseHandler.handle(req);
            } finally {
              pendingDelayedControls -= 1;
              release();
            }
          }
        } else if (
          currentDelayMs > 0 &&
          (pathname.endsWith("/ssr") || pathname.includes("/form/"))
        ) {
          await waitWithReclamp(Date.now(), currentDelayMs);
        }
      }
      return baseHandler.handle(req);
    },
    close() {
      clearAllWaiters();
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
    getDelayMs: () => currentDelayMs,
    setDelayMs: (ms) => {
      updateDelayMs(ms);
    },
    close() {
      handler.close();
      server.close();
      repo.close();
    },
  };
}
