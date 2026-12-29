import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const priorities = ["low", "medium", "high"] as const;
export const statuses = ["backlog", "in_progress", "done"] as const;

export type IssuePriority = (typeof priorities)[number];
export type IssueStatus = (typeof statuses)[number];

export const projectsTable = sqliteTable("projects", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  color: text("color").notNull(),
  createdAt: text("created_at").notNull(),
});

export const issuesTable = sqliteTable("issues", {
  id: text("id").primaryKey(),
  projectId: text("project_id")
    .notNull()
    .references(() => projectsTable.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  status: text("status", { enum: statuses }).notNull(),
  priority: text("priority", { enum: priorities }).notNull(),
  assignee: text("assignee").notNull(),
  done: integer("done", { mode: "boolean" }).notNull(),
  createdAt: text("created_at").notNull(),
});

export const commentsTable = sqliteTable("comments", {
  id: text("id").primaryKey(),
  issueId: text("issue_id")
    .notNull()
    .references(() => issuesTable.id, { onDelete: "cascade" }),
  author: text("author").notNull(),
  body: text("body").notNull(),
  createdAt: text("created_at").notNull(),
});

export type ProjectRow = typeof projectsTable.$inferSelect;
export type IssueRow = typeof issuesTable.$inferSelect;
export type CommentRow = typeof commentsTable.$inferSelect;
