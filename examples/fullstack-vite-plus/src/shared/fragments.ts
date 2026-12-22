import { eq, fragment, includeFragment } from "@doeixd/uivm/client";
import { comments, issues, projects } from "./tables.js";

// Co-located fragment for comment items inside an issue thread
export const CommentItemFragment = fragment(comments, {
  id: true,
  issueId: true,
  author: true,
  body: true,
  createdAt: true,
});

// Co-located fragment for rows in the Project Issues list
export const IssueRowFragment = fragment(issues, {
  id: true,
  projectId: true,
  key: true,
  title: true,
  status: true,
  priority: true,
  assignee: true,
  done: true,
  createdAt: true,
  comments: includeFragment(CommentItemFragment, {
    on: (issue, comment) => eq(comment.issueId, issue.id),
    orderBy: (comment) => comment.createdAt,
  }),
});

// Extended fragment for the nested Issue Detail page (adds `description`)
export const IssueDetailFragment = IssueRowFragment.extend({
  description: true,
});

// Co-located fragment for sidebar & overview Project cards
export const ProjectCardFragment = fragment(projects, {
  id: true,
  slug: true,
  name: true,
  description: true,
  color: true,
  createdAt: true,
});
