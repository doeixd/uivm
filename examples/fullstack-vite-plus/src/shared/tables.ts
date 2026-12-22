import { createDb, localSingleton } from "@doeixd/uivm/client";
import { tableFromDrizzle } from "@doeixd/uivm/drizzle";
import { commentsTable, issuesTable, projectsTable } from "../db/schema.js";

// Server-owned tables derived directly from our Drizzle SQLite schema
export const projects = tableFromDrizzle(projectsTable, {
  name: "projects",
  validate: (row) => row.name.trim().length > 0 && row.slug.trim().length > 0,
});

export const issues = tableFromDrizzle(issuesTable, {
  name: "issues",
  validate: (row) => row.title.trim().length > 0,
});

export const comments = tableFromDrizzle(commentsTable, {
  name: "comments",
  validate: (row) => row.body.trim().length > 0,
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

export const pulseDb = createDb({
  projects,
  issues,
  comments,
  route,
  filters,
});
