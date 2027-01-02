import { describe, expect, expectTypeOf, it } from "vitest";
import { and, eq, param, table, upper } from "../src/query.js";
import { fragment, includeFragment } from "../src/fragment.js";
import { view } from "../src/view-builder.js";
import { defineBundle } from "../src/pipeline/define-bundle.js";

type Issue = { id: string; projectId: string; title: string; createdAt: string };
const issues = table<Issue>("issues");
const comments = table<{ id: string; issueId: string; body: string }>("comments");
const header = fragment(issues, { id: true, projectId: true, title: true, createdAt: true });
const list = view("issuesPage", {
  from: { issues }, params: { projectId: param.string() }, wireProjection: "minimal",
  query: (q, t, p) => q.from({ i: t.issues })
    .where(({ i }) => eq(i.projectId, p.projectId))
    .select(({ i }) => header.select(q, i, t))
    .orderBy(({ i }) => i.createdAt, "desc").orderBy(({ i }) => i.id, "asc").limit(25),
});
function withComments(limit?: number) {
  const thread = header.extend({
    comments: includeFragment(fragment(comments, { id: true, issueId: true, body: true }), {
      on: (i, c) => eq(c.issueId, i.id), orderBy: c => c.id, limit,
    }),
  });
  return view("detail", {
    from: { issues, comments }, params: { scope: param.string(), issueId: param.string() },
    query: (q, t, p) => q.from({ issue: t.issues })
      .where(({ issue }) => and(eq(issue.projectId, p.scope), eq(issue.id, p.issueId)))
      .select(({ issue }) => thread.select(q, issue, t)),
  });
}
const detail = withComments();

describe("overflow previews", () => {
  function preview(mode = "valid") {
    const source = mode === "other" ? table<Issue>("issues") : issues;
    return view("preview", {
      from: { source }, params: { group: param.string(), selected: param.string() },
      wireProjection: mode === "full" ? "full" : "minimal",
      query: (q, t, p) => {
        const rows = q.from({ item: t.source })
          .where(({ item }) => mode === "unkeyed" ? eq(item.projectId, p.group) :
            and(eq(item.id, mode === "reuse" ? p.group : p.selected),
              eq(mode === "scope" ? item.title : item.projectId, p.group)))
          .select(({ item }) => ({
            id: mode === "key" ? item.title : item.id,
            projectId: mode === "remap" ? item.title : item.projectId,
            title: mode === "computed" ? upper(item.title) : mode === "column" ? item.createdAt : item.title,
            ...(mode === "extra" ? { another: item.createdAt } : {}),
          }));
        if (mode === "limit") return rows.limit(1);
        if (mode === "hidden") return rows.orderBy(({ item }) => item.createdAt);
        return rows;
      },
    });
  }
  const overflowPreview = { view: preview(), maxBytes: 64 };
  const options = { list, detail, sameWatermark: true, overflowPreview };

  it("preserves the preview type and maps both route bindings by column", () => {
    const bundle = defineBundle(options);
    expectTypeOf(bundle.overflowPreview!.view).toEqualTypeOf<typeof overflowPreview.view>();
    expect(bundle.overflowPreview?.view).toBe(overflowPreview.view);
    expect(bundle.overflowPreview?.maxBytes).toBe(64);
    expect(bundle.overflowPreview?.id).toMatchObject({ column: "selected", serverColumn: "id" });
    expect(bundle.overflowPreview?.scope).toMatchObject({ column: "group", serverColumn: "projectId" });
    expect(Object.isFrozen(bundle.overflowPreview)).toBe(true);
    expect(defineBundle({ list, detail })).not.toHaveProperty("overflowPreview");
  });

  it("requires a shared watermark and a strict sub-budget after the index", () => {
    for (const sameWatermark of [undefined, false]) {
      expect(() => defineBundle({ ...options, sameWatermark })).toThrow(/sameWatermark/);
    }
    const siblings = view("siblings", {
      from: { issues }, params: { projectId: param.string() },
      query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.projectId))
        .select(({ i }) => header.select(q, i, t)).orderBy(({ i }) => i.createdAt, "desc").orderBy(({ i }) => i.id),
    });
    const index = { view: siblings, maxRows: 10, maxBytes: 36 };
    expect(defineBundle({ ...options, index, maxBytes: 101 }).overflowPreview?.maxBytes).toBe(64);
    expect(() => defineBundle({ ...options, index, maxBytes: 100 })).toThrow(RangeError);
    expect(() => defineBundle({ ...options, index, maxBytes: 99 })).toThrow(RangeError);
    for (const maxBytes of [0, -1, NaN, 1.5, Infinity, 128 * 1024]) {
      expect(() => defineBundle({ ...options, overflowPreview: { ...overflowPreview, maxBytes } })).toThrow(RangeError);
    }
    expect(() => defineBundle({ ...options, index, overflowPreview: {
      ...overflowPreview, view: { ...overflowPreview.view, name: index.view.name },
    } })).toThrow(/distinct/);
  });

  it("refuses incorrect bindings, includes, limits and name collisions", () => {
    for (const mode of ["other", "key", "scope", "reuse", "unkeyed", "remap", "limit"]) {
      expect(() => defineBundle({ ...options, overflowPreview: { view: preview(mode), maxBytes: 1 } }), mode)
        .toThrow(/keyed/);
    }
    for (const candidate of [{ ...detail, name: "nested" }, { ...overflowPreview.view, name: list.name },
      { ...overflowPreview.view, name: detail.name }]) {
      expect(() => defineBundle({ ...options, overflowPreview: { view: candidate, maxBytes: 1 } })).toThrow(/distinct/);
    }
  });

  it("requires direct detail columns in both selection and wire projection", () => {
    for (const mode of ["computed", "column", "extra", "full", "hidden"]) {
      expect(() => defineBundle({ ...options, overflowPreview: { view: preview(mode), maxBytes: 1 } }), mode)
        .toThrow(/direct subset|minimal wire/);
    }
  });
});

describe("optional sibling index", () => {
  function sibling(mode = "valid") {
    const source = mode === "table" ? table<Issue>("issues") : issues;
    return view("siblings", {
      from: { source }, params: { group: param.string() }, wireProjection: "minimal",
      query: (q, t, p) => {
        const rows = q.from({ item: t.source })
          .where(({ item }) => eq(mode === "scope" ? item.title : item.projectId, p.group))
          .select(({ item }) => ({
            id: mode === "key" ? item.title : item.id,
            projectId: mode === "remap" ? item.title : item.projectId,
            createdAt: item.createdAt, title: item.title,
          }));
        if (mode === "short") return rows.orderBy(({ item }) => item.id);
        const ordered = rows.orderBy(({ item }) => mode === "column" ? item.title : item.createdAt,
          mode === "direction" ? "asc" : "desc").orderBy(({ item }) => item.id);
        return mode === "limit" ? ordered.limit(50) : ordered;
      },
    });
  }
  const index = { view: sibling(), maxRows: 500, maxBytes: 65_536 };

  it("preserves view typing and matches columns across aliases and parameter names", () => {
    const bundle = defineBundle({ list, detail, index, sameWatermark: true });
    expectTypeOf(bundle.index!.view).toEqualTypeOf<typeof index.view>();
    expect(bundle.index?.view).toBe(index.view);
    expect(bundle.index?.scope).toMatchObject({ column: "group", serverColumn: "projectId" });
    expect(bundle.index?.maxRows).toBe(500);
    expect(bundle.index?.maxBytes).toBe(65_536);
    expect(bundle.sameWatermark).toBe(true);
    expect(Object.isFrozen(bundle.index)).toBe(true);
  });

  it("allows either option independently and preserves the prior default shape", () => {
    expect(defineBundle({ list, detail, index })).not.toHaveProperty("sameWatermark");
    expect(defineBundle({ list, detail, sameWatermark: true })).not.toHaveProperty("index");
    expect(defineBundle({ list, detail, sameWatermark: false })).not.toHaveProperty("sameWatermark");
    expect(() => defineBundle({ list, detail, sameWatermark: "false" as never })).toThrow(/boolean/);
  });

  it("requires explicit bounded rows and reserves bytes for the other branches", () => {
    const configure = (maxRows: number, maxBytes: number) =>
      defineBundle({ list, detail, maxBytes: 100, index: { view: index.view, maxRows, maxBytes } });
    expect(configure(1, 1).index?.maxRows).toBe(1);
    expect(configure(1000, 99).index?.maxBytes).toBe(99);
    for (const n of [undefined as never, 0, -1, 0.2, NaN, Infinity]) {
      expect(() => configure(n, 1)).toThrow(RangeError);
      expect(() => configure(1, n)).toThrow(RangeError);
    }
    expect(() => configure(1001, 1)).toThrow(RangeError);
    expect(() => configure(1, 100)).toThrow(RangeError);
    expect(() => configure(1, 101)).toThrow(RangeError);
  });

  it("rejects a bounded, misordered, differently scoped, or unrelated index", () => {
    for (const mode of ["table", "scope", "key", "remap", "short", "direction", "column", "limit"]) {
      const candidate = sibling(mode);
      expect(() => defineBundle({ list, detail, index: { ...index, view: candidate } }), mode).toThrow(/index/);
    }
    for (const name of [list.name, detail.name]) {
      expect(() => defineBundle({ list, detail, index: { ...index, view: { ...index.view, name } } })).toThrow(/index/);
    }
  });

  it("rejects a nested thread in the sibling index", () => {
    const nested = header.extend({
      comments: includeFragment(fragment(comments, { id: true, issueId: true }), {
        on: (i, c) => eq(c.issueId, i.id),
      }),
    });
    const expanded = view("siblingThreads", {
      from: { issues, comments }, params: { projectId: param.string() },
      query: (q, t, p) => q.from({ i: t.issues })
        .where(({ i }) => eq(i.projectId, p.projectId)).select(({ i }) => nested.select(q, i, t))
        .orderBy(({ i }) => i.createdAt, "desc").orderBy(({ i }) => i.id),
    });
    expect(() => defineBundle({ list, detail, index: { ...index, view: expanded } })).toThrow(/index/);
  });
});

describe("optional bundle parent", () => {
  const projects = table<{ id: string; slug: string }>("projects");
  const parent = view("activeProject", {
    from: { projects }, params: { activeId: param.string() },
    query: (q, t, p) => q.from({ project: t.projects })
      .where(({ project }) => eq(project.id, p.activeId))
      .select(({ project }) => ({ id: project.id, slug: project.slug })),
  });

  it("maps the parent's PK to the list scope without requiring identical parameter names", () => {
    const bundle = defineBundle({ parent, list, detail });
    expectTypeOf(bundle.parent).toEqualTypeOf<typeof parent | undefined>();
    expect(bundle.parent).toBe(parent);
    expect(bundle.parentId).toMatchObject({ serverColumn: "id", column: "activeId" });
    expect(bundle.scope).toMatchObject({ serverColumn: "projectId", column: "projectId" });
    expect(bundle.detailScope).toMatchObject({ serverColumn: "projectId", column: "scope" });
    expect(defineBundle({ list, detail })).not.toHaveProperty("parent");
    expect(defineBundle({ list, detail })).not.toHaveProperty("parentId");
  });

  it("requires the projected key and the parameter target to both be the parent PK", () => {
    for (const mode of ["non-key", "remapped", "multiple"]) {
      const invalid = view("invalid", {
        from: { projects }, params: { activeId: param.string(), slug: param.string() },
        query: (q, t, p) => q.from({ project: t.projects })
          .where(({ project }) => mode === "multiple"
            ? and(eq(project.id, p.activeId), eq(project.slug, p.slug))
            : eq(mode === "non-key" ? project.slug : project.id, p.activeId))
          .select(({ project }) => ({ id: mode === "remapped" ? project.slug : project.id })),
      });
      expect(() => defineBundle({ parent: invalid, list, detail })).toThrow(/primary key/);
    }
  });

  it("rejects a parent sharing a table or a view name with its descendants", () => {
    const sameTable = view("sameTable", {
      from: { issues }, params: { id: param.string() },
      query: (q, t, p) => q.from({ issue: t.issues }).where(({ issue }) => eq(issue.id, p.id))
        .select(({ issue }) => ({ id: issue.id })),
    });
    for (const invalid of [sameTable, { ...parent, name: list.name }, { ...parent, name: detail.name }]) {
      expect(() => defineBundle({ parent: invalid, list, detail })).toThrow(/distinct/);
    }
  });

  it("rejects a multi-row parent or a parent with its own included collection", () => {
    const all = view("allProjects", {
      from: { projects },
      query: (q, t) => q.from({ p: t.projects }).select(({ p }) => ({ id: p.id })),
    });
    const expanded = fragment(projects, {
      id: true,
      issues: includeFragment(header, { on: (project, issue) => eq(issue.projectId, project.id) }),
    });
    const nested = view("expanded", {
      from: { projects, issues }, params: { activeId: param.string() },
      query: (q, t, p) => q.from({ project: t.projects }).where(({ project }) => eq(project.id, p.activeId))
        .select(({ project }) => expanded.select(q, project, t)),
    });
    for (const invalid of [all, nested]) {
      expect(() => defineBundle({ parent: invalid, list, detail })).toThrow(/primary key/);
    }
  });

  it("requires the list to fit one bounded page only when a parent is present", () => {
    function page(count?: number) {
      return view("page", {
        from: { issues }, params: { projectId: param.string() },
        query: (q, t, p) => {
          const rows = q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.projectId))
            .select(({ i }) => header.select(q, i, t)).orderBy(({ i }) => i.id);
          return count === undefined ? rows : rows.limit(count);
        },
      });
    }
    expect(defineBundle({ parent, list: page(100), detail }).parent).toBe(parent);
    for (const large of [page(), page(101)]) {
      expect(() => defineBundle({ parent, list: large, detail })).toThrow(/bounded/);
      expect(defineBundle({ list: large, detail }).list).toBe(large);
    }
  });
});

describe("defineBundle", () => {
  it("preserves the original view types and maps route equalities by root column", () => {
    const bundle = defineBundle({ list, detail });
    expectTypeOf(bundle.list).toEqualTypeOf<typeof list>();
    expectTypeOf(bundle.detail).toEqualTypeOf<typeof detail>();
    expect(bundle.list).toBe(list);
    expect(bundle.detail).toBe(detail);
    expect(bundle.scope.column).toBe("projectId");
    expect(bundle.detailScope.column).toBe("scope");
    expect(bundle.id.column).toBe("issueId");
    expect(bundle.first).toBe(10);
    expect(bundle.maxBytes).toBe(128 * 1024);
    expect(defineBundle({ list, detail, first: 100, maxBytes: 5 })).toMatchObject({ first: 100, maxBytes: 5 });
  });

  it("rejects unsafe bounds", () => {
    for (const invalid of [0, -1, 1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => defineBundle({ list, detail, first: invalid })).toThrow(RangeError);
      expect(() => defineBundle({ list, detail, maxBytes: invalid })).toThrow(RangeError);
    }
    expect(() => defineBundle({ list, detail, first: 101 })).toThrow(RangeError);
  });

  it("rejects implicit and nonunique orders and an ID before the last term", () => {
    for (const mode of ["none", "timestamp", "reversed"]) {
      const unordered = view("unordered", {
        from: { issues }, params: { scope: param.string() },
        query: (q, t, p) => {
          const rows = q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.scope))
            .select(({ i }) => header.select(q, i, t));
          if (mode === "none") return rows.limit(25);
          if (mode === "timestamp") return rows.orderBy(({ i }) => i.createdAt);
          return rows.orderBy(({ i }) => i.id).orderBy(({ i }) => i.createdAt);
        },
      });
      expect(() => defineBundle({ list: unordered, detail })).toThrow(/ordering/);
    }
  });

  it("rejects unrelated roots even with identical names, incompatible scopes and reused params", () => {
    for (const source of [issues, table<Issue>("issues")]) {
      const wrong = view("wrong", {
        from: { source }, params: { scope: param.string(), issueId: param.string() },
        query: (q, t, p) => q.from({ i: t.source })
          .where(({ i }) => and(eq(source === issues ? i.title : i.projectId, p.scope), eq(i.id, p.issueId)))
          .select(({ i }) => ({ id: i.id, projectId: i.projectId })),
      });
      expect(() => defineBundle({ list, detail: wrong })).toThrow(/scope|same table/);
    }
    const sameParam = view("same", {
      from: { issues }, params: { scope: param.string() },
      query: (q, t, p) => q.from({ i: t.issues })
        .where(({ i }) => and(eq(i.projectId, p.scope), eq(i.id, p.scope)))
        .select(({ i }) => ({ id: i.id, projectId: i.projectId })),
    });
    expect(() => defineBundle({ list, detail: sameParam })).toThrow(/scope/);
  });

  it("rejects child windows that the compact plan cannot represent", () => {
    expect(() => defineBundle({ list, detail: withComments(1) })).toThrow(/includes/);
  });

  it("rejects includes nested inside a child selection", () => {
    const replies = table<{ id: string; commentId: string }>("replies");
    const comment = fragment(comments, {
      id: true,
      replies: includeFragment(fragment(replies, { id: true }), {
        on: (c, r) => eq(r.commentId, c.id),
      }),
    });
    const threads = header.extend({
      comments: includeFragment(comment, { on: (i, c) => eq(c.issueId, i.id) }),
    });
    const nested = view("nested", {
      from: { issues, comments, replies }, params: { scope: param.string(), key: param.string() },
      query: (q, t, p) => q.from({ i: t.issues })
        .where(({ i }) => and(eq(i.id, p.key), eq(i.projectId, p.scope)))
        .select(({ i }) => threads.select(q, i, t)),
    });
    expect(() => defineBundle({ list, detail: nested })).toThrow(/includes/);
  });

  it("rejects remapped keys and unprojected sort columns", () => {
    const aliased = view("aliased", {
      from: { issues }, params: { scope: param.string() },
      query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.scope))
        .select(({ i }) => ({ id: i.title, projectId: i.projectId })).orderBy(({ i }) => i.id),
    });
    expect(() => defineBundle({ list: aliased, detail })).toThrow(/project/);
    const hidden = view("hidden", {
      from: { issues }, params: { scope: param.string() },
      query: (q, t, p) => q.from({ i: t.issues }).where(({ i }) => eq(i.projectId, p.scope))
        .select(({ i }) => ({ id: i.id, projectId: i.projectId }))
        .orderBy(({ i }) => i.createdAt).orderBy(({ i }) => i.id),
    });
    expect(() => defineBundle({ list: hidden, detail })).toThrow(/ordering/);
  });
});
