import { describe, expect, expectTypeOf, it } from "vitest";
import { and, eq, param, table, upper, type Table } from "../src/query.js";
import { fragment, includeFragment } from "../src/fragment.js";
import { view } from "../src/view-builder.js";
import { defineListDetail, inferListDetail, type PreviewOf } from "../src/list-detail.js";

interface Issue {
  id: string;
  projectId: string;
  title: string;
  assignee: string | null;
  description: string;
}
const route = { projectId: "p1", issueId: "i1" };
const row = { id: "i1", projectId: "p1", title: "", assignee: null };

function schema(issues: Table<Issue> = table<Issue>("issues")) {
  const comments = table<{ id: string; issueId: string; body: string }>("comments");
  const header = fragment(issues, { id: true, projectId: true, title: true, assignee: true });
  const expanded = header.extend({
    description: true,
    comments: includeFragment(fragment(comments, { id: true, body: true }), {
      on: (issue, comment) => eq(comment.issueId, issue.id),
    }),
  });
  const list = view("list", {
    from: { issues }, params: { projectId: param.string() },
    query: (q, t, p) => q.from({ i: t.issues })
      .where(({ i }) => eq(i.projectId, p.projectId))
      .select(({ i }) => header.select(q, i, t)).limit(25),
  });
  const detail = view("detail", {
    from: { issues, comments }, params: { projectId: param.string(), issueId: param.string() },
    query: (q, t, p) => q.from({ issue: t.issues })
      .where(({ issue }) => and(eq(issue.projectId, p.projectId), eq(issue.id, p.issueId)))
      .select(({ issue }) => expanded.select(q, issue, t)),
  });
  const relation = defineListDetail({
    list, detail, preview: "auto", warm: { ahead: 25 },
    params: issue => ({ projectId: issue.projectId, issueId: issue.id }),
  });
  return { issues, list, detail, header, relation };
}

describe("list/detail projection compatibility", () => {
  it("derives exactly the inherited scalar fields and requires complete confirmed coverage", () => {
    const { relation, list, detail } = schema();
    type Preview = PreviewOf<typeof relation>;
    expectTypeOf<keyof Preview>().toEqualTypeOf<"id" | "projectId" | "title" | "assignee">();
    expectTypeOf<Preview["title"]>().toBeString();
    if (false) {
      const preview = {} as Preview;
      // @ts-expect-error A description requires authoritative detail.
      preview.description;
      // @ts-expect-error Nested streams are never transferred to a preview.
      preview.comments;
    }
    const p = relation.projection;
    expect(p.reason).toBeUndefined();
    expect(p.key(route)).toBe("i1");
    const canonical = Object.fromEntries(detail.plan.params.map(p => [p.key, [route[p.column as keyof typeof route]]]));
    expect(p.project(row, canonical)).toBe(p.project(row, route));
    expect(p.project(row, { ...route, issueId: ["i1", "i2"] })).toBeUndefined();
    expect(p.project({ ...row, description: "private" }, route)).toEqual(row);
    expect(p.project({ ...row, assignee: undefined }, route)).toBeUndefined();
    expect(p.project({ ...row, projectId: "p2" }, route)).toBeUndefined();
    expect(p.project({ ...row, id: "i2" }, route)).toBeUndefined();
    expect(p.project(row, { issueId: "i1" })).toBeUndefined();
    const auto = inferListDetail(list, detail)!;
    expect(auto.params(row)).toEqual(route);
    expect(auto).toBe(inferListDetail(list, detail));
  });

  it("requires shared lineage for independently declared fragment projections", () => {
    const { issues, detail } = schema();
    const separate = fragment(issues, { id: true, projectId: true, title: true });
    const list = view("otherList", {
      from: { issues }, query: (q, t) => q.from({ i: t.issues })
        .select(({ i }) => separate.select(q, i, t)),
    });
    expect(inferListDetail(list, detail)).toBeUndefined();
  });

  it("falls back to loading for disabled reuse and missing local proof metadata", () => {
    const { list, detail, relation } = schema();
    const off = defineListDetail({ list, detail, params: relation.params, preview: false });
    expect(off.projection.project(row, route)).toBeUndefined();
    expect(off.projection.project(row, route, "detail")).toEqual(row);
    // A serialized plan alone cannot establish same-generation authorization.
    expect(inferListDetail({ ...list, plan: { ...list.plan } }, detail)).toBeUndefined();
  });

  it("keeps identity and scope checks even if not rendered", () => {
    const { list, detail, header, relation } = schema();
    const narrow = defineListDetail({
      list, detail, params: relation.params, preview: { from: header, fields: ["title"] },
    });
    expectTypeOf<keyof PreviewOf<typeof narrow>>().toEqualTypeOf<"title">();
    expect(narrow.projection.project({ ...row, assignee: undefined }, route)).toEqual({ title: "" });
    expect(narrow.projection.project({ ...row, projectId: "p2" }, route)).toBeUndefined();
    expect(narrow.projection.project({ title: "" }, route)).toBeUndefined();
  });

  it("does not infer cross-generation, scoped or filtered target membership", () => {
    const { list, issues } = schema();
    expect(inferListDetail(list, schema().detail)).toBeUndefined();
    const scoped = schema(table<Issue>("issues", { scope: () => () => true }));
    expect(scoped.relation.projection.reason).toBe("scope-mismatch");
    const filtered = view("filtered", {
      from: { issues }, params: { issueId: param.string() },
      query: (q, t, p) => q.from({ i: t.issues })
        .where(({ i }) => and(eq(i.id, p.issueId), eq(i.title, "published")))
        .select(({ i }) => ({ id: i.id, title: i.title })),
    });
    expect(inferListDetail(list, filtered)).toBeUndefined();
  });

  it("accepts direct renames and rejects an opaque transform or a mismatched origin", () => {
    const { issues } = schema();
    const list = view("renamed", {
      from: { issues }, query: (q,t) => q.from({ i: t.issues })
        .select(({ i }) => ({ key: i.id, label: i.title })),
    });
    const detail = view("target", {
      from: { issues }, params: { issueId: param.string() },
      query: (q,t,p) => q.from({ issue: t.issues }).where(({ issue }) => eq(issue.id, p.issueId))
        .select(({ issue }) => ({ key: issue.id, label: issue.title, description: issue.description })),
    });
    expect(inferListDetail(list, detail)?.projection.project({ key: "i1", label: "A" }, route))
      .toEqual({ key: "i1", label: "A" });
    const differentNames = view("otherNames", {
      from: { issues }, query: (q,t) => q.from({ i: t.issues })
        .select(({ i }) => ({ key: i.id, heading: i.title })),
    });
    const auto = inferListDetail(differentNames, detail)!;
    const source = { key: "i1", heading: "Renamed" };
    const target = { key: "i1", label: "Renamed" };
    expect(auto.projection.project(source, route)).toEqual(target);
    expect(auto.projection.project(target, route, "detail")).toEqual(target);
    expect(auto.projection.project({ ...target, heading: undefined }, route)).toBeUndefined();
    const declared = defineListDetail({
      list: differentNames, detail, params: issue => ({ issueId: issue.key }),
    });
    expectTypeOf<keyof PreviewOf<typeof declared>>().toEqualTypeOf<"key">();
    expect(declared.projection.project(source, route)).toEqual({ key: "i1" });
    for (const kind of ["function", "different-column"]) {
      const invalid = view("invalid", {
        from: { issues }, query: (q,t) => q.from({ i: t.issues })
          .select(({ i }) => ({ key: i.id, label: kind === "function" ? upper(i.title) : i.description })),
      });
      expect(inferListDetail(invalid, detail)).toBeUndefined();
    }
  });
});
