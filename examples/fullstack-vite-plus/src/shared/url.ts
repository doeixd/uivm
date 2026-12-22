/**
 * Isomorphic, strictly typed URL <-> `localSingleton` definitions shared by
 * BOTH the SSR server (`src/server/runtime.ts`) and browser (`src/client/router.ts`).
 *
 * - `routeUrl` syncs nested path segments (`/projects/:projectId/issues/:issueId`)
 * - `filtersUrl` syncs typed query params (`?status=in_progress&priority=high&q=epoch`)
 *   with automatic default elision so clean URLs stay free of `?status=all&q=`.
 */
import { defineUrlState, urlParam } from "@doeixd/uivm/client";
import { filters, route } from "./tables.js";

export const routeUrl = defineUrlState(route, {
  routes: [
    { pattern: "/projects/:projectId/issues/:issueId", fixed: { page: "issueDetail" as const } },
    { pattern: "/projects/:projectId/settings", fixed: { page: "settings" as const, issueId: "" } },
    { pattern: "/projects/:projectId/issues", fixed: { page: "issues" as const, issueId: "" } },
    { pattern: "/projects/:projectId", fixed: { page: "issues" as const, issueId: "" } },
    { pattern: "/", fixed: { page: "overview" as const, projectId: "p-core", issueId: "" } },
  ],
  history: "push",
});

export const filtersUrl = defineUrlState(filters, {
  query: {
    status: urlParam.enum(["all", "backlog", "in_progress", "done"] as const, "all"),
    priority: urlParam.enum(["all", "low", "medium", "high"] as const, "all"),
    search: urlParam.string("", { key: "q" }),
  },
  history: "replace",
});
