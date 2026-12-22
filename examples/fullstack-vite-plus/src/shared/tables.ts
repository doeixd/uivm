import type { ValidationIssue } from "@doeixd/uivm/core";
import { createDb, localSingleton } from "@doeixd/uivm/client";
import { tableFromDrizzle } from "@doeixd/uivm/drizzle";
import { commentsTable, issuesTable, projectsTable } from "../db/schema.js";

// Server-owned tables derived directly from our Drizzle SQLite schema
// Structured field-level `validate` rules run identically on BOTH client (`validateTableRow`) and server!
export const projects = tableFromDrizzle(projectsTable, {
  name: "projects",
  validate: (row) => {
    const out: ValidationIssue[] = [];
    const name = row.name.trim();
    const slug = row.slug.trim();
    if (name.length < 2) {
      out.push({ path: "name", message: "Project name must be at least 2 characters." });
    } else if (name.length > 60) {
      out.push({ path: "name", message: "Project name must be 60 characters or fewer." });
    }
    if (slug.length < 2 || !/^[a-z0-9-]+$/.test(slug)) {
      out.push({ path: "slug", message: "Slug must be lowercase letters, numbers, or hyphens." });
    }
    return out;
  },
});

export const issues = tableFromDrizzle(issuesTable, {
  name: "issues",
  validate: (row) => {
    const out: ValidationIssue[] = [];
    const title = row.title.trim();
    if (title.length < 3) {
      out.push({ path: "title", message: "Issue title must be at least 3 characters." });
    } else if (title.length > 140) {
      out.push({ path: "title", message: "Issue title must be 140 characters or fewer." });
    }
    return out;
  },
});

export const comments = tableFromDrizzle(commentsTable, {
  name: "comments",
  validate: (row) => {
    const out: ValidationIssue[] = [];
    const body = row.body.trim();
    if (body.length < 2) {
      out.push({ path: "body", message: "Comment must be at least 2 characters." });
    } else if (body.length > 2000) {
      out.push({ path: "body", message: "Comment must be 2,000 characters or fewer." });
    }
    return out;
  },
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

export const pulseDb = createDb({
  projects,
  issues,
  comments,
  route,
  filters,
  theme,
});
