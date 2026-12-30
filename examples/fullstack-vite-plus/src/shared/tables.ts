import {
  BasicIndex,
  collectionOptions,
  createDb,
  createId,
  localOnlyCollectionOptions,
  localSingleton,
  localTable,
} from "@doeixd/uivm/client";
import { tableFromDrizzle } from "@doeixd/uivm/drizzle";
import {
  commentsTable,
  issuesTable,
  priorities,
  projectsTable,
  statuses,
  type IssuePriority,
  type IssueStatus,
} from "../db/schema.js";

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
  defaultId: () => `i-n${createId().slice(0, 7)}`,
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
      (statuses as readonly string[]).includes(s) || "Invalid issue status.",
    priority: (s) =>
      (priorities as readonly string[]).includes(s) || "Invalid issue priority.",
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
  status: "all" | IssueStatus;
  priority: "all" | IssuePriority;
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
  apiDelayMs: number;
}

export const runtime = localSingleton<RuntimeState>("runtime", { role: "admin", apiDelayMs: 0 });

/** Lightweight clicked-issue summary cached in local UI state so IssueDetailPage always has the title/key immediately (even for issues #26+ or after Load More). */
export interface IssuePreview {
  readonly id: string;
  readonly projectId: string;
  readonly key: string;
  readonly title: string;
  readonly status: IssueStatus;
  readonly priority: IssuePriority;
  readonly assignee: string;
}

export interface SiblingListSnapshot {
  readonly projectId: string;
  readonly ids: readonly string[];
  readonly previews: Readonly<Record<string, IssuePreview>>;
}

/** Local application UI state (keyboard focus cursor, Vim chord, overlays, mobile drawer) stored in UIVM. */
export interface UiState {
  focusedIssueId: string;
  previewIssue: IssuePreview | null;
  siblingList: SiblingListSnapshot | null;
  visibleLimitByProject: Readonly<Record<string, number>>;
  chord: string;
  paletteOpen: boolean;
  paletteQuery: string;
  paletteIndex: number;
  shortcutsOpen: boolean;
  sidebarOpen: boolean;
}

export const ui = localSingleton<UiState>("ui", {
  focusedIssueId: "",
  previewIssue: null,
  siblingList: null,
  visibleLimitByProject: {},
  chord: "",
  paletteOpen: false,
  paletteQuery: "",
  paletteIndex: 0,
  shortcutsOpen: false,
  sidebarOpen: false,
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

export interface IssueDraftEntry {
  readonly title: string;
  readonly priority: IssuePriority;
}

export interface IssueDraftState {
  readonly byProject: Readonly<Record<string, IssueDraftEntry>>;
}

export const issueDraft = localSingleton<IssueDraftState>("issueDraft", {
  byProject: {},
});

export interface CommentDraftState {
  readonly author: string;
  readonly byIssue: Readonly<Record<string, string>>;
}

export const commentDraft = localSingleton<CommentDraftState>("commentDraft", {
  author: "Ada",
  byIssue: {},
});

export interface PinItem {
  issueId: string;
  projectId: string;
  key: string;
  title: string;
  position: number;
}

/**
 * First-class TanStack DB `collectionOptions()` descriptor — safe to import on
 * both server and browser; materialized per client via `client.dbClient`.
 */
export const pins = collectionOptions("pulse:pins", () =>
  localOnlyCollectionOptions<PinItem>({
    id: "pulse:pins",
    getKey: (p) => p.issueId,
    autoIndex: "eager",
    defaultIndexType: BasicIndex,
  }),
);

export const pulseDb = createDb({
  projects,
  issues,
  comments,
  pins,
  filters,
  theme,
  runtime,
  ui,
  toasts,
  projectModal,
  issueDraft,
  commentDraft,
});
