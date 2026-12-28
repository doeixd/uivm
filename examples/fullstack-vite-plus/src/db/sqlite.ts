/**
 * Zero-boilerplate SQLite persistence powered by Node's built-in `node:sqlite`
 * (`DatabaseSync`) + `@doeixd/uivm/drizzle` (`createSqlitePersistence`).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createSqlitePersistence,
  type SqlitePersistenceAdapter,
} from "@doeixd/uivm/drizzle";
import {
  commentsTable,
  issuesTable,
  projectsTable,
  type CommentRow,
  type IssueRow,
  type ProjectRow,
} from "./schema.js";

export interface PulseSqliteRepo {
  readonly dbPath: string;
  readonly persistence: SqlitePersistenceAdapter;
  loadAll(): { projects: ProjectRow[]; issues: IssueRow[]; comments: CommentRow[] };
  counts(): { projects: number; issues: number; comments: number };
  close(): void;
}

const SEED_PROJECTS: ProjectRow[] = [
  { id: "p-core", slug: "core-runtime", name: "Core Runtime", description: "Cut-line planner, DeltaFrame wire protocol, and SolidJS 2.0 DOM sink.", color: "#38bdf8", createdAt: "2026-01-10T09:00:00.000Z" },
  { id: "p-sync", slug: "sync-engine", name: "Sync & Persistence", description: "SSE reconnects, offline FIFO queue, BroadcastChannel tabs, and Drizzle SQLite.", color: "#a78bfa", createdAt: "2026-01-12T11:30:00.000Z" },
  { id: "p-design", slug: "design-system", name: "Design System", description: "Composable fragments, surfaces, and fine-grained zero-VDOM components.", color: "#34d399", createdAt: "2026-01-15T14:15:00.000Z" },
];

const SEED_ISSUES: IssueRow[] = [
  { id: "i-101", projectId: "p-core", key: "CORE-101", title: "Add column-granular createProjection store rows", description: "Ensure toggling `done` never re-computes unrelated column bindings like `title` or `assignee`.", status: "done", priority: "high", assignee: "Ada", done: true, createdAt: "2026-02-01T10:00:00.000Z" },
  { id: "i-102", projectId: "p-core", key: "CORE-102", title: "Enforce paramEpoch ordering on rapid route transitions", description: "Model-checked via CutParamsFixed.tla: drop stale frames from older route epochs.", status: "in_progress", priority: "high", assignee: "Grace", done: false, createdAt: "2026-02-03T12:00:00.000Z" },
  { id: "i-103", projectId: "p-core", key: "CORE-103", title: "Expose mountSurface helper for upward-composed screens", description: "Auto-mount declared views, bind writes/singletons, and dispose everything on unmount.", status: "backlog", priority: "medium", assignee: "Linus", done: false, createdAt: "2026-02-05T15:30:00.000Z" },
  { id: "i-201", projectId: "p-sync", key: "SYNC-201", title: "Persist offline mutation queue to localStorage", description: "Replay queued mutations in strict FIFO order on reconnect with idempotent server acks.", status: "in_progress", priority: "high", assignee: "Ada", done: false, createdAt: "2026-02-06T09:15:00.000Z" },
  { id: "i-202", projectId: "p-sync", key: "SYNC-202", title: "Write-through Drizzle SQLite adapter for Pulse template", description: "Persist every insert, patch, batch, and delete to real SQLite via node:sqlite.", status: "done", priority: "medium", assignee: "Grace", done: true, createdAt: "2026-02-07T16:40:00.000Z" },
  { id: "i-301", projectId: "p-design", key: "UI-301", title: "Co-located fragments for Project cards & Issue details", description: "Compile Fate-style fragment specs directly into TanStack DB select + include.", status: "backlog", priority: "low", assignee: "Margaret", done: false, createdAt: "2026-02-08T11:00:00.000Z" },
];

const SEED_COMMENTS: CommentRow[] = [
  { id: "c-1", issueId: "i-102", author: "Ada", body: "Verified with tla-ts across 263 distinct reachable states — zero stale-frame flashes.", createdAt: "2026-02-04T09:00:00.000Z" },
  { id: "c-2", issueId: "i-102", author: "Grace", body: "Switching projects rapidly now keeps old rows visible with `waiting: true` until the latest epoch lands.", createdAt: "2026-02-04T11:20:00.000Z" },
  { id: "c-3", issueId: "i-201", author: "Linus", body: "Try toggling Offline Mode in Project Settings, editing an issue, and going back online!", createdAt: "2026-02-06T14:00:00.000Z" },
];

export function openPulseSqlite(dbPath = "./data/pulse.db"): PulseSqliteRepo {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  const persistence = createSqlitePersistence(
    db,
    { projects: projectsTable, issues: issuesTable, comments: commentsTable },
    { autoMigrate: true, wal: true },
  );

  persistence.seedIfEmpty({
    projects: SEED_PROJECTS,
    issues: SEED_ISSUES,
    comments: SEED_COMMENTS,
  });

  const loadAll = () => {
    const initial = persistence.loadInitial();
    return {
      projects: (initial.projects ?? []) as unknown as ProjectRow[],
      issues: (initial.issues ?? []) as unknown as IssueRow[],
      comments: (initial.comments ?? []) as unknown as CommentRow[],
    };
  };

  return {
    dbPath,
    persistence,
    loadAll,
    counts() {
      const { projects, issues, comments } = loadAll();
      return { projects: projects.length, issues: issues.length, comments: comments.length };
    },
    close() {
      db.close();
    },
  };
}
