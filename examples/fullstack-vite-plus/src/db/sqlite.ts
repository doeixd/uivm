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
import { SEED_COMMENTS, SEED_ISSUES, SEED_PROJECTS } from "./solid-seed.js";

export interface PulseSqliteRepo {
  readonly dbPath: string;
  readonly persistence: SqlitePersistenceAdapter;
  loadAll(): { projects: ProjectRow[]; issues: IssueRow[]; comments: CommentRow[] };
  counts(): { projects: number; issues: number; comments: number };
  close(): void;
}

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
