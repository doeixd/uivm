import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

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
  status: text("status").$type<"backlog" | "in_progress" | "done">().notNull(),
  priority: text("priority").$type<"low" | "medium" | "high">().notNull(),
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
