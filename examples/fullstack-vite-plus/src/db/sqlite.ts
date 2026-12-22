/**
 * Real SQLite persistence powered by Node's built-in `node:sqlite` (`DatabaseSync`)
 * + Drizzle ORM (`drizzle-orm/sqlite-core` schema).
 *
 * Zero native C++ compilation required on Windows/macOS/Linux.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommentRow, IssueRow, ProjectRow } from "./schema.js";

export interface PulseSqliteRepo {
  readonly dbPath: string;
  loadAll(): {
    projects: ProjectRow[];
    issues: IssueRow[];
    comments: CommentRow[];
  };
  upsertProject(row: ProjectRow): void;
  deleteProject(id: string): void;
  upsertIssue(row: IssueRow): void;
  deleteIssue(id: string): void;
  upsertComment(row: CommentRow): void;
  deleteComment(id: string): void;
  counts(): { projects: number; issues: number; comments: number };
  close(): void;
}

const SEED_PROJECTS: ProjectRow[] = [
  {
    id: "p-core",
    slug: "core-runtime",
    name: "Core Runtime",
    description: "Cut-line planner, DeltaFrame wire protocol, and SolidJS 2.0 DOM sink.",
    color: "#38bdf8",
    createdAt: "2026-01-10T09:00:00.000Z",
  },
  {
    id: "p-sync",
    slug: "sync-engine",
    name: "Sync & Persistence",
    description: "SSE reconnects, offline FIFO queue, BroadcastChannel tabs, and Drizzle SQLite.",
    color: "#a78bfa",
    createdAt: "2026-01-12T11:30:00.000Z",
  },
  {
    id: "p-design",
    slug: "design-system",
    name: "Design System",
    description: "Composable fragments, surfaces, and fine-grained zero-VDOM components.",
    color: "#34d399",
    createdAt: "2026-01-15T14:15:00.000Z",
  },
];

const SEED_ISSUES: IssueRow[] = [
  {
    id: "i-101",
    projectId: "p-core",
    key: "CORE-101",
    title: "Add column-granular createProjection store rows",
    description: "Ensure toggling `done` never re-computes unrelated column bindings like `title` or `assignee`.",
    status: "done",
    priority: "high",
    assignee: "Ada",
    done: true,
    createdAt: "2026-02-01T10:00:00.000Z",
  },
  {
    id: "i-102",
    projectId: "p-core",
    key: "CORE-102",
    title: "Enforce paramEpoch ordering on rapid route transitions",
    description: "Model-checked via CutParamsFixed.tla: drop stale frames from older route epochs.",
    status: "in_progress",
    priority: "high",
    assignee: "Grace",
    done: false,
    createdAt: "2026-02-03T12:00:00.000Z",
  },
  {
    id: "i-103",
    projectId: "p-core",
    key: "CORE-103",
    title: "Expose mountSurface helper for upward-composed screens",
    description: "Auto-mount declared views, bind writes/singletons, and dispose everything on unmount.",
    status: "backlog",
    priority: "medium",
    assignee: "Linus",
    done: false,
    createdAt: "2026-02-05T15:30:00.000Z",
  },
  {
    id: "i-201",
    projectId: "p-sync",
    key: "SYNC-201",
    title: "Persist offline mutation queue to localStorage",
    description: "Replay queued mutations in strict FIFO order on reconnect with idempotent server acks.",
    status: "in_progress",
    priority: "high",
    assignee: "Ada",
    done: false,
    createdAt: "2026-02-06T09:15:00.000Z",
  },
  {
    id: "i-202",
    projectId: "p-sync",
    key: "SYNC-202",
    title: "Write-through Drizzle SQLite adapter for Pulse template",
    description: "Persist every insert, patch, batch, and delete to real SQLite via node:sqlite.",
    status: "done",
    priority: "medium",
    assignee: "Grace",
    done: true,
    createdAt: "2026-02-07T16:40:00.000Z",
  },
  {
    id: "i-301",
    projectId: "p-design",
    key: "UI-301",
    title: "Co-located fragments for Project cards & Issue details",
    description: "Compile Fate-style fragment specs directly into TanStack DB select + include.",
    status: "backlog",
    priority: "low",
    assignee: "Margaret",
    done: false,
    createdAt: "2026-02-08T11:00:00.000Z",
  },
];

const SEED_COMMENTS: CommentRow[] = [
  {
    id: "c-1",
    issueId: "i-102",
    author: "Ada",
    body: "Verified with tla-ts across 263 distinct reachable states — zero stale-frame flashes.",
    createdAt: "2026-02-04T09:00:00.000Z",
  },
  {
    id: "c-2",
    issueId: "i-102",
    author: "Grace",
    body: "Switching projects rapidly now keeps old rows visible with `waiting: true` until the latest epoch lands.",
    createdAt: "2026-02-04T11:20:00.000Z",
  },
  {
    id: "c-3",
    issueId: "i-201",
    author: "Linus",
    body: "Try toggling Offline Mode in Project Settings, editing an issue, and going back online!",
    createdAt: "2026-02-06T14:00:00.000Z",
  },
];

export function openPulseSqlite(dbPath = "./data/pulse.db"): PulseSqliteRepo {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA journal_mode = WAL;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      color TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS issues (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL,
      assignee TEXT NOT NULL,
      done INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  const upsertProjectStmt = db.prepare(`
    INSERT INTO projects (id, slug, name, description, color, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      slug = excluded.slug,
      name = excluded.name,
      description = excluded.description,
      color = excluded.color,
      created_at = excluded.created_at
  `);
  const deleteProjectStmt = db.prepare("DELETE FROM projects WHERE id = ?");

  const upsertIssueStmt = db.prepare(`
    INSERT INTO issues (id, project_id, key, title, description, status, priority, assignee, done, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      key = excluded.key,
      title = excluded.title,
      description = excluded.description,
      status = excluded.status,
      priority = excluded.priority,
      assignee = excluded.assignee,
      done = excluded.done,
      created_at = excluded.created_at
  `);
  const deleteIssueStmt = db.prepare("DELETE FROM issues WHERE id = ?");

  const upsertCommentStmt = db.prepare(`
    INSERT INTO comments (id, issue_id, author, body, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      issue_id = excluded.issue_id,
      author = excluded.author,
      body = excluded.body,
      created_at = excluded.created_at
  `);
  const deleteCommentStmt = db.prepare("DELETE FROM comments WHERE id = ?");

  const upsertProject = (row: ProjectRow) => {
    upsertProjectStmt.run(row.id, row.slug, row.name, row.description, row.color, row.createdAt);
  };
  const upsertIssue = (row: IssueRow) => {
    upsertIssueStmt.run(
      row.id,
      row.projectId,
      row.key,
      row.title,
      row.description,
      row.status,
      row.priority,
      row.assignee,
      row.done ? 1 : 0,
      row.createdAt,
    );
  };
  const upsertComment = (row: CommentRow) => {
    upsertCommentStmt.run(row.id, row.issueId, row.author, row.body, row.createdAt);
  };

  // Seed initial demo workspace when empty
  const existingProjects = (db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n;
  if (existingProjects === 0) {
    for (const p of SEED_PROJECTS) upsertProject(p);
    for (const i of SEED_ISSUES) upsertIssue(i);
    for (const c of SEED_COMMENTS) upsertComment(c);
  }

  return {
    dbPath,
    loadAll() {
      const projects = (
        db.prepare("SELECT id, slug, name, description, color, created_at FROM projects ORDER BY id").all() as any[]
      ).map((r) => ({
        id: String(r.id),
        slug: String(r.slug),
        name: String(r.name),
        description: String(r.description),
        color: String(r.color),
        createdAt: String(r.created_at),
      }));

      const issues = (
        db
          .prepare(
            "SELECT id, project_id, key, title, description, status, priority, assignee, done, created_at FROM issues ORDER BY id",
          )
          .all() as any[]
      ).map((r) => ({
        id: String(r.id),
        projectId: String(r.project_id),
        key: String(r.key),
        title: String(r.title),
        description: String(r.description),
        status: r.status as IssueRow["status"],
        priority: r.priority as IssueRow["priority"],
        assignee: String(r.assignee),
        done: Boolean(r.done),
        createdAt: String(r.created_at),
      }));

      const comments = (
        db.prepare("SELECT id, issue_id, author, body, created_at FROM comments ORDER BY id").all() as any[]
      ).map((r) => ({
        id: String(r.id),
        issueId: String(r.issue_id),
        author: String(r.author),
        body: String(r.body),
        createdAt: String(r.created_at),
      }));

      return { projects, issues, comments };
    },
    upsertProject,
    deleteProject(id: string) {
      deleteProjectStmt.run(id);
    },
    upsertIssue,
    deleteIssue(id: string) {
      deleteIssueStmt.run(id);
    },
    upsertComment,
    deleteComment(id: string) {
      deleteCommentStmt.run(id);
    },
    counts() {
      return {
        projects: (db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n,
        issues: (db.prepare("SELECT COUNT(*) AS n FROM issues").get() as { n: number }).n,
        comments: (db.prepare("SELECT COUNT(*) AS n FROM comments").get() as { n: number }).n,
      };
    },
    close() {
      db.close();
    },
  };
}
