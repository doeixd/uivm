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

  const countsStmt = db.prepare(
    "SELECT (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM issues) AS issues, (SELECT COUNT(*) FROM comments) AS comments",
  );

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
      const row = countsStmt.get() as
        | { projects: number | bigint; issues: number | bigint; comments: number | bigint }
        | undefined;
      return {
        projects: Number(row?.projects ?? 0),
        issues: Number(row?.issues ?? 0),
        comments: Number(row?.comments ?? 0),
      };
    },
    close() {
      db.close();
    },
  };
}
