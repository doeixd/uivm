import { createDb, createId, localSingleton, localTable } from "@doeixd/uivm/client";
import { tableFromDrizzle } from "@doeixd/uivm/drizzle";
import { commentsTable, issuesTable, projectsTable } from "../db/schema.js";

const slugify = (value: unknown): string =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");

// Server-owned tables derived directly from our Drizzle SQLite schema with
// declarative `defaultId`, context-aware `defaults(input)`, and per-field `rules`
// enforced on BOTH client (`draft.insert` / `txState.patch`) and server (`createFormHandler` / RPC)!
export const projects = tableFromDrizzle(projectsTable, {
  name: "projects",
  defaultId: () => `p-${createId().slice(0, 8)}`,
  defaults: (input) => ({
    slug: slugify(input?.name) || `project-${createId().slice(0, 6)}`,
    description: "New @doeixd/uivm project workspace.",
    color: "#38bdf8",
    createdAt: new Date().toISOString(),
  }),
  rules: {
    slug: (s) =>
      (s.trim().length >= 2 && /^[a-z0-9-]+$/.test(s.trim())) ||
      "Slug must be lowercase letters, numbers, or hyphens.",
    name: (s) => {
      const len = s.trim().length;
      if (len < 2) return "Project name must be at least 2 characters.";
      if (len > 60) return "Project name must be 60 characters or fewer.";
      return true;
    },
  },
});

export const issues = tableFromDrizzle(issuesTable, {
  name: "issues",
  defaultId: () => `i-${createId().slice(0, 8)}`,
  defaults: (input) => {
    const prefix =
      String(input?.projectId ?? "p-core")
        .replace(/^p-/, "")
        .slice(0, 4)
        .toUpperCase() || "ISS";
    return {
      key: `${prefix}-${100 + Math.floor(Math.random() * 900)}`,
      description: "",
      status: "backlog" as const,
      priority: "medium" as const,
      assignee: "Ada",
      done: false,
      createdAt: new Date().toISOString(),
    };
  },
  rules: {
    projectId: (s) => s.trim().length > 0 || "Project is required.",
    key: (s) => s.trim().length > 0 || "Issue key is required.",
    title: (s) => {
      const len = s.trim().length;
      if (len < 3) return "Issue title must be at least 3 characters.";
      if (len > 140) return "Issue title must be 140 characters or fewer.";
      return true;
    },
    status: (s) =>
      s === "backlog" || s === "in_progress" || s === "done" || "Invalid issue status.",
    priority: (s) =>
      s === "low" || s === "medium" || s === "high" || "Invalid issue priority.",
  },
});

export const comments = tableFromDrizzle(commentsTable, {
  name: "comments",
  defaultId: () => `c-${createId().slice(0, 8)}`,
  defaults: () => ({
    author: "Ada",
    createdAt: new Date().toISOString(),
  }),
  rules: {
    issueId: (s) => s.trim().length > 0 || "Issue is required.",
    body: (s) => {
      const len = s.trim().length;
      if (len < 2) return "Comment must be at least 2 characters.";
      if (len > 2000) return "Comment must be 2,000 characters or fewer.";
      return true;
    },
  },
});

export interface FilterState {
  status: "all" | "backlog" | "in_progress" | "done";
  priority: "all" | "low" | "medium" | "high";
  search: string;
}

export const filters = localSingleton<FilterState>(
  "filters",
  { status: "all", priority: "all", search: "" },
  { broadcast: true },
);

export interface ThemeState {
  mode: "dark" | "light";
}

export const theme = localSingleton<ThemeState>(
  "theme",
  { mode: "dark" },
  { persist: "pulse:theme", broadcast: true },
);

export interface RuntimeState {
  role: "admin" | "member";
}

export const runtime = localSingleton<RuntimeState>("runtime", { role: "admin" });

/** Local application UI state (keyboard focus cursor, Vim chord, overlays) stored in UIVM. */
export interface UiState {
  focusedIssueId: string;
  chord: string;
  paletteOpen: boolean;
  paletteQuery: string;
  paletteIndex: number;
  shortcutsOpen: boolean;
}

export const ui = localSingleton<UiState>("ui", {
  focusedIssueId: "",
  chord: "",
  paletteOpen: false,
  paletteQuery: "",
  paletteIndex: 0,
  shortcutsOpen: false,
});

let toastSeq = 0;

export interface ToastItem {
  id: string;
  seq: number;
  kind: "error" | "success" | "info";
  message: string;
}

// Bounded FIFO & auto-expiring local table — zero manual eviction or setTimeout glue!
export const toasts = localTable<ToastItem>("toasts", {
  key: "id",
  defaultId: () => `toast-${createId().slice(0, 8)}`,
  defaults: () => ({ seq: ++toastSeq }),
  maxRows: 3,
  ttlMs: (row) => (row.kind === "error" ? 5000 : 3200),
});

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
  filters,
  theme,
  runtime,
  ui,
  toasts,
  projectModal,
  issueDraft,
  commentDraft,
});
