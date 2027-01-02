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

// Co-located fragment for rows in the Project Issues list (lean projection; comment counts come from server aggregate)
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
});

// Extended fragment for the nested Issue Detail page (adds `description` + full `comments` thread)
export const IssueDetailFragment = IssueRowFragment.extend({
  description: true,
  comments: includeFragment(CommentItemFragment, {
    on: (issue, comment) => eq(comment.issueId, issue.id),
    orderBy: (comment) => comment.createdAt,
  }),
});

// Keep the relation explicit so the static compiler can follow it without
// evaluating the application. The graph test checks both comment projections.
export const IssueDiscussionFragment = fragment(issues, {
  id: true,
  projectId: true,
  comments: includeFragment(CommentItemFragment, {
    on: (issue, comment) => eq(comment.issueId, issue.id),
    orderBy: (comment) => comment.createdAt,
  }),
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
