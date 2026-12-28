import { Schema } from "@doeixd/uivm/core";
import { createDb, localSingleton, localTable } from "@doeixd/uivm/client";
import { tableFromDrizzle } from "@doeixd/uivm/drizzle";
import { commentsTable, issuesTable, projectsTable } from "../db/schema.js";

// Shared Effect Schemas — auto-converted to Standard Schema v1 inside `tableFromDrizzle`
// and enforced identically on BOTH client (`validateTableRow`) and server (`IvmValidationError.issues`)!
export const ProjectSchema = Schema.Struct({
  id: Schema.String,
  slug: Schema.String.pipe(
    Schema.check(
      Schema.makeFilter(
        (s: string) =>
          (s.trim().length >= 2 && /^[a-z0-9-]+$/.test(s.trim())) ||
          "Slug must be lowercase letters, numbers, or hyphens.",
      ),
    ),
  ),
  name: Schema.String.pipe(
    Schema.check(
      Schema.makeFilter((s: string) => {
        const len = s.trim().length;
        if (len < 2) return "Project name must be at least 2 characters.";
        if (len > 60) return "Project name must be 60 characters or fewer.";
        return true;
      }),
    ),
  ),
  description: Schema.String,
  color: Schema.String,
  createdAt: Schema.String,
});

export const IssueSchema = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  key: Schema.String,
  title: Schema.String.pipe(
    Schema.check(
      Schema.makeFilter((s: string) => {
        const len = s.trim().length;
        if (len < 3) return "Issue title must be at least 3 characters.";
        if (len > 140) return "Issue title must be 140 characters or fewer.";
        return true;
      }),
    ),
  ),
  description: Schema.String,
  status: Schema.Literals(["backlog", "in_progress", "done"]),
  priority: Schema.Literals(["low", "medium", "high"]),
  assignee: Schema.String,
  done: Schema.Boolean,
  createdAt: Schema.String,
});

export const CommentSchema = Schema.Struct({
  id: Schema.String,
  issueId: Schema.String,
  author: Schema.String,
  body: Schema.String.pipe(
    Schema.check(
      Schema.makeFilter((s: string) => {
        const len = s.trim().length;
        if (len < 2) return "Comment must be at least 2 characters.";
        if (len > 2000) return "Comment must be 2,000 characters or fewer.";
        return true;
      }),
    ),
  ),
  createdAt: Schema.String,
});

// Server-owned tables derived directly from our Drizzle SQLite schema + Effect Schema validation
export const projects = tableFromDrizzle(projectsTable, {
  name: "projects",
  schema: ProjectSchema,
});

export const issues = tableFromDrizzle(issuesTable, {
  name: "issues",
  schema: IssueSchema,
});

export const comments = tableFromDrizzle(commentsTable, {
  name: "comments",
  schema: CommentSchema,
});

// Browser-owned singleton local tables (participate natively in joins & parameterized cuts!)
export type RoutePage = "overview" | "issues" | "issueDetail" | "settings";

export interface RouteState {
  page: RoutePage;
  projectId: string;
  issueId: string;
}

export const route = localSingleton<RouteState>("route", {
  page: "overview",
  projectId: "p-core",
  issueId: "",
});

export interface FilterState {
  status: "all" | "backlog" | "in_progress" | "done";
  priority: "all" | "low" | "medium" | "high";
  search: string;
}

export const filters = localSingleton<FilterState>("filters", {
  status: "all",
  priority: "all",
  search: "",
});

export interface ThemeState {
  mode: "dark" | "light";
}

export const theme = localSingleton<ThemeState>("theme", {
  mode: "dark",
});

export interface RuntimeState {
  online: boolean;
  queuedCount: number;
  role: "admin" | "member";
}

export const runtime = localSingleton<RuntimeState>("runtime", {
  online: true,
  queuedCount: 0,
  role: "admin",
});

/** Local application UI state (keyboard focus cursor, Vim chord, overlays, pending ops) stored in UIVM. */
export interface UiState {
  focusedIssueId: string;
  chord: string;
  pendingOps: number;
  paletteOpen: boolean;
  paletteQuery: string;
  paletteIndex: number;
  shortcutsOpen: boolean;
}

export const ui = localSingleton<UiState>("ui", {
  focusedIssueId: "",
  chord: "",
  pendingOps: 0,
  paletteOpen: false,
  paletteQuery: "",
  paletteIndex: 0,
  shortcutsOpen: false,
});

export interface ToastItem {
  id: string;
  seq: number;
  kind: "error" | "success" | "info";
  message: string;
}

export const toasts = localTable<ToastItem>("toasts", { key: "id" });

export interface ProjectModalState {
  open: boolean;
  name: string;
  description: string;
  color: string;
}

export const projectModal = localSingleton<ProjectModalState>("projectModal", {
  open: false,
  name: "",
  description: "",
  color: "#38bdf8",
});

export interface IssueDraftState {
  title: string;
  priority: "low" | "medium" | "high";
}

export const issueDraft = localSingleton<IssueDraftState>("issueDraft", {
  title: "",
  priority: "medium",
});

export interface CommentDraftState {
  body: string;
  author: string;
}

export const commentDraft = localSingleton<CommentDraftState>("commentDraft", {
  body: "",
  author: "Ada",
});

export const pulseDb = createDb({
  projects,
  issues,
  comments,
  route,
  filters,
  theme,
  runtime,
  ui,
  toasts,
  projectModal,
  issueDraft,
  commentDraft,
});
