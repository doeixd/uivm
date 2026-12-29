import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFormHandler,
  createInMemoryTransport,
  createMemoryUrlAdapter,
  createServer,
  createSqlitePersistence,
  defineUrlState,
  localSingleton,
} from "../src/index.js";
import {
  collectionFromDrizzle,
  compileDrizzleArtifacts,
  fromDrizzle,
  type CreateOf,
  type DraftOf,
  type ErrorsOf,
  type FieldOf,
  type FilterOf,
  type InputOf,
  type InsertOf,
  type KeyOf,
  type PatchOf,
  type RelationsOf,
  type RowOf,
} from "../src/drizzle-model.js";
import {
  createFilters,
  createForm,
  defineResource,
  toTanStackColumns,
} from "../src/drizzle-forms.js";

// ---------------------------------------------------------------------------
// Structural Drizzle table fixture builders (zero runtime drizzle-orm import,
// matching exact `drizzle-orm/sqlite-core` runtime symbols & column shapes)
// ---------------------------------------------------------------------------

interface MockColumnOptions<V = any, Primary extends boolean = false> {
  readonly name: string;
  readonly sqlType: "text" | "integer" | "real" | "blob";
  readonly dataType: "string" | "number" | "boolean" | "json" | "date" | "buffer";
  readonly columnType: string;
  readonly primary?: Primary;
  readonly notNull?: boolean;
  readonly isUnique?: boolean;
  readonly hasDefault?: boolean;
  readonly default?: unknown;
  readonly defaultFn?: () => V;
  readonly enumValues?: readonly string[];
  readonly generated?: { readonly as: unknown; readonly type: "stored" | "virtual" };
  readonly readOnly?: boolean;
}

function makeCol<V = any, Primary extends boolean = false>(opts: MockColumnOptions<V, Primary>) {
  return {
    name: opts.name,
    primary: (opts.primary ?? false) as Primary,
    notNull: opts.notNull ?? false,
    isUnique: opts.isUnique ?? false,
    hasDefault:
      opts.hasDefault ??
      (opts.default !== undefined || typeof opts.defaultFn === "function"),
    ...(opts.default !== undefined ? { default: opts.default } : {}),
    ...(opts.defaultFn !== undefined ? { defaultFn: opts.defaultFn } : {}),
    ...(opts.enumValues !== undefined ? { enumValues: opts.enumValues } : {}),
    ...(opts.generated !== undefined ? { generated: opts.generated } : {}),
    ...(opts.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    dataType: opts.dataType,
    columnType: opts.columnType,
    getSQLType: () => opts.sqlType,
    _: { isPrimaryKey: (opts.primary ?? false) as Primary },
  };
}

interface MockFkSpec {
  readonly columns: readonly { readonly name: string }[];
  readonly foreignTable: Record<PropertyKey, unknown>;
  readonly foreignColumns: readonly { readonly name: string }[];
}

function makeTypedTable<Row extends object, Insert extends object = Row>() {
  return <Cols extends Record<string, ReturnType<typeof makeCol<any, any>>>>(
    tableName: string,
    columns: Cols,
    extras?: {
      readonly foreignKeys?: readonly MockFkSpec[];
      readonly compositePrimaryKey?: readonly string[];
    },
  ) => makeTable<Row, Insert, Cols>(tableName, columns, extras);
}

function makeTable<
  Row extends object,
  Insert extends object = Row,
  Cols extends Record<string, ReturnType<typeof makeCol<any, any>>> = Record<string, ReturnType<typeof makeCol<any, any>>>,
>(
  tableName: string,
  columns: Cols,
  extras?: {
    readonly foreignKeys?: readonly MockFkSpec[];
    readonly compositePrimaryKey?: readonly string[];
  },
) {
  const inlineFks = (extras?.foreignKeys ?? []).map((fk) => ({
    reference: () => ({
      name: `${tableName}_${fk.columns.map((c) => c.name).join("_")}_fk`,
      columns: fk.columns,
      foreignTable: fk.foreignTable,
      foreignColumns: fk.foreignColumns,
    }),
  }));

  const extraBuilder = extras?.compositePrimaryKey
    ? () => [
        {
          isPrimaryKey: true,
          columns: extras.compositePrimaryKey!.map((colKey) => columns[colKey] ?? { name: colKey }),
        },
      ]
    : undefined;

  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
    [Symbol.for("drizzle:Columns")]: columns,
    [Symbol.for("drizzle:SQLiteInlineForeignKeys")]: inlineFks,
    ...(extraBuilder
      ? {
          [Symbol.for("drizzle:ExtraConfigBuilder")]: extraBuilder,
          [Symbol.for("drizzle:ExtraConfigColumns")]: columns,
        }
      : {}),
    _: { name: tableName },
    $inferSelect: {} as Row,
    $inferInsert: {} as Insert,
    ...columns,
  };
}

// ---------------------------------------------------------------------------
// Shared Pulse schema factory parameterized by priority vocabulary
// ---------------------------------------------------------------------------

const STATUSES = ["backlog", "in_progress", "done"] as const;
type Status = (typeof STATUSES)[number];

interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  createdAt: string;
}

interface CommentRow {
  id: string;
  issueId: string;
  author: string;
  body: string;
  createdAt: string;
}

function buildPulseSchema<const P extends readonly [string, ...string[]]>(
  priorities: P,
  opts?: {
    readonly includePrivateColumn?: boolean;
    readonly dynamicDefaultSpy?: () => string;
  },
) {
  type Priority = P[number];

  interface IssueRow {
    id: string;
    projectId: string;
    key: string;
    title: string;
    description: string | null;
    priority: Priority;
    status: Status;
    done: boolean;
    assignee: string;
    createdAt: string;
    internalNotes?: string | null;
  }

  interface IssueInsert {
    id?: string;
    projectId: string;
    key?: string;
    title: string;
    description?: string | null;
    priority?: Priority;
    status?: Status;
    done?: boolean;
    assignee?: string;
    createdAt?: string;
    internalNotes?: string | null;
  }

  const projectsTable = makeTable<ProjectRow>("projects", {
    id: makeCol<string, true>({
      name: "id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      primary: true,
      notNull: true,
    }),
    slug: makeCol<string>({
      name: "slug",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      isUnique: true,
    }),
    name: makeCol<string>({
      name: "name",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    description: makeCol<string>({
      name: "description",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "",
    }),
    createdAt: makeCol<string>({
      name: "created_at",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: { queryChunks: ["CURRENT_TIMESTAMP"], sql: true },
    }),
  });

  const issueColumns: Record<string, ReturnType<typeof makeCol>> = {
    id: makeCol<string, true>({
      name: "id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      primary: true,
      notNull: true,
    }),
    projectId: makeCol<string>({
      name: "project_id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    key: makeCol<string>({
      name: "key",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    title: makeCol<string>({
      name: "title",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    description: makeCol<string | null>({
      name: "description",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: false,
    }),
    priority: makeCol<Priority>({
      name: "priority",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      enumValues: priorities,
      default: "medium",
    }),
    status: makeCol<Status>({
      name: "status",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      enumValues: STATUSES,
      default: "backlog",
    }),
    done: makeCol<boolean>({
      name: "done",
      sqlType: "integer",
      dataType: "boolean",
      columnType: "SQLiteBoolean",
      notNull: true,
      default: false,
    }),
    assignee: makeCol<string>({
      name: "assignee",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "Ada",
    }),
    createdAt: makeCol<string>({
      name: "created_at",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      ...(opts?.dynamicDefaultSpy
        ? { defaultFn: opts.dynamicDefaultSpy }
        : { default: { queryChunks: ["CURRENT_TIMESTAMP"], sql: true } }),
    }),
  };

  if (opts?.includePrivateColumn) {
    issueColumns.internalNotes = makeCol<string | null>({
      name: "internal_notes",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: false,
    });
  }

  const issuesTable = makeTable<IssueRow, IssueInsert>(
    "issues",
    issueColumns,
    {
      foreignKeys: [
        {
          columns: [issueColumns.projectId!],
          foreignTable: projectsTable,
          foreignColumns: [projectsTable.id],
        },
      ],
    },
  );

  const commentColumns = {
    id: makeCol<string, true>({
      name: "id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      primary: true,
      notNull: true,
    }),
    issueId: makeCol<string>({
      name: "issue_id",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    author: makeCol<string>({
      name: "author",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
      default: "Ada",
    }),
    body: makeCol<string>({
      name: "body",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
    createdAt: makeCol<string>({
      name: "created_at",
      sqlType: "text",
      dataType: "string",
      columnType: "SQLiteText",
      notNull: true,
    }),
  };

  const commentsTable = makeTable<CommentRow>("comments", commentColumns, {
    foreignKeys: [
      {
        columns: [commentColumns.issueId],
        foreignTable: issuesTable,
        foreignColumns: [issueColumns.id!],
      },
    ],
  });

  return { projects: projectsTable, issues: issuesTable, comments: commentsTable };
}

function configurePulse<const P extends readonly [string, ...string[]]>(
  priorities: P,
  opts?: { readonly includePrivateColumn?: boolean; readonly dynamicDefaultSpy?: () => string },
) {
  let seq = 0;
  const schema = buildPulseSchema(priorities, opts);
  const model = fromDrizzle(schema);
  const pulse = model.configure({
    entities: {
      projects: {
        defaultId: () => `p-${++seq}`,
        publish: {
          read: ["id", "slug", "name", "description", "createdAt"],
          create: ["slug", "name", "description"],
          patch: ["name", "description"],
          filter: ["slug", "name"],
          sort: ["id", "name", "createdAt"],
        },
      },
      issues: {
        defaultId: () => `i-${++seq}`,
        defaults: (partial) => ({
          key: `ISS-${100 + seq}`,
          description: null,
          assignee: "Ada",
          createdAt: "2026-01-01T00:00:00.000Z",
          ...(partial.projectId ? {} : { projectId: "p-core" }),
        }),
        fields: {
          title: { trim: true, minLength: 3, maxLength: 140 },
          description: { control: "textarea", rows: 5 },
          priority: { label: "Priority", control: "select" },
        },
        publish: {
          read: [
            "id",
            "projectId",
            "key",
            "title",
            "description",
            "priority",
            "status",
            "done",
            "assignee",
            "createdAt",
          ],
          create: ["title", "priority"],
          patch: ["title", "description", "priority"],
          filter: ["status", "priority", "title", "key"],
          sort: ["id", "createdAt", "priority"],
        },
      },
      comments: {
        defaultId: () => `c-${++seq}`,
        fields: {
          body: { trim: true, minLength: 2, maxLength: 2000 },
        },
        publish: {
          read: ["id", "issueId", "author", "body", "createdAt"],
          create: ["body"],
          patch: ["body"],
          filter: ["author", "body"],
          sort: ["createdAt"],
        },
      },
    },
  });

  return { schema, model, pulse };
}

// ---------------------------------------------------------------------------
// 1. THE PULSE ACCEPTANCE TEST
// ---------------------------------------------------------------------------

describe("Follow-up 7: Pulse acceptance test", () => {
  it("keeps inferred union, validator, forms, filters, URL decoder, and exhaustive maps in lockstep when adding 'urgent'", () => {
    const basePriorities = ["low", "medium", "high"] as const;
    const extendedPriorities = ["low", "medium", "high", "urgent"] as const;

    const { pulse: basePulse } = configurePulse(basePriorities);
    const { pulse } = configurePulse(extendedPriorities);

    // Compile-time inferred type checks
    type IssueRow = RowOf<typeof pulse.tables.issues>;
    type SqlInsert = InsertOf<typeof pulse.tables.issues>;
    type IssueKey = KeyOf<typeof pulse.tables.issues>;
    type Priority = FieldOf<typeof pulse.tables.issues, "priority">;
    type CreateIssue = CreateOf<typeof pulse.tables.issues>;
    type PatchIssue = PatchOf<typeof pulse.tables.issues>;
    type IssueRelations = RelationsOf<typeof pulse.tables.issues>;

    // Exhaustive color map catches missing "urgent" at compile time!
    // @ts-expect-error Property 'urgent' is missing in type '{ low: string; medium: string; high: string; }'
    const incompletePriorityColors: Record<Priority, string> = {
      low: "#94a3b8",
      medium: "#f59e0b",
      high: "#ef4444",
    };
    expect(incompletePriorityColors.low).toBe("#94a3b8");

    const completePriorityColors: Record<Priority, string> = {
      low: "#94a3b8",
      medium: "#f59e0b",
      high: "#ef4444",
      urgent: "#dc2626",
    };
    expect(Object.keys(completePriorityColors)).toEqual(["low", "medium", "high", "urgent"]);

    // Verify operation-specific inferred types
    const createPayload: CreateIssue = { title: "Fix urgent crash", priority: "urgent" };
    const createMinimal: CreateIssue = { title: "Use default priority" };
    const patchPayload: PatchIssue = { description: null, priority: "urgent" };
    const keySample: IssueKey = "i-1";
    const rowSample: Pick<IssueRow, "id" | "priority"> = { id: keySample, priority: "urgent" };
    const insertSample: SqlInsert = { projectId: "p-1", title: "SQL insert" };
    const relsSample: IssueRelations = pulse.relations.issues;
    expect(createPayload.priority).toBe("urgent");
    expect(createMinimal.title).toBe("Use default priority");
    expect(patchPayload.description).toBeNull();
    expect(rowSample.priority).toBe("urgent");
    expect(insertSample.projectId).toBe("p-1");
    expect(relsSample.project?.toEntity).toBe("projects");

    // 1. Runtime validator rejects "urgent" on 3-value schema, accepts it on 4-value schema
    expect(basePulse.schemas.issues.create.validate({ title: "Fix crash", priority: "urgent" }).ok).toBe(false);
    const validUrgent = pulse.schemas.issues.create.validate({ title: "  Fix crash  ", priority: "urgent" });
    expect(validUrgent.ok).toBe(true);
    if (validUrgent.ok) {
      expect(validUrgent.value).toEqual({ title: "Fix crash", priority: "urgent" });
    }
    expect(pulse.schemas.issues.patch.validate({ priority: "urgent" }).ok).toBe(true);

    // Standard Schema v1 validation agrees
    const stdRes = pulse.schemas.issues.create["~standard"].validate({
      title: "Fix crash",
      priority: "urgent",
    });
    expect("value" in stdRes && stdRes.value).toEqual({ title: "Fix crash", priority: "urgent" });

    // 2. quickCreate & editIssue forms stay in lockstep
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: {
        title: { label: "Issue title", placeholder: "New issue title..." },
        priority: true,
      },
      context: ["projectId"],
      reset: { title: "" },
    });

    const editIssue = pulse.form("issues", {
      name: "editIssue",
      mode: "edit",
      fields: ["title", "description", "priority"],
      context: ["id"],
    });

    type QuickDraft = DraftOf<typeof quickCreate>;
    type QuickInput = InputOf<typeof quickCreate>;
    type QuickErrors = ErrorsOf<typeof quickCreate>;
    const sampleDraft: QuickDraft = { title: "", priority: "urgent" };
    const sampleInput: QuickInput = { title: "Ship it", priority: "urgent" };
    const sampleErr: QuickErrors = { title: "Too short" };
    expect(sampleDraft.priority).toBe("urgent");
    expect(sampleInput.priority).toBe("urgent");
    expect(sampleErr.title).toBe("Too short");

    expect(quickCreate.fields.priority.options.map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
      "urgent",
    ]);
    expect(editIssue.fields.priority.options.map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
      "urgent",
    ]);

    // 3. issueFilters options and URL decoder agree
    const issueFilters = pulse.filters("issues", {
      search: { fields: ["title", "key"], urlKey: "q" },
      status: { all: true },
      priority: { all: true },
    });

    type IssueFilterState = FilterOf<typeof issueFilters>;
    const sampleFilter: IssueFilterState = { search: "", status: "all", priority: "urgent" };
    expect(sampleFilter.priority).toBe("urgent");

    expect(issueFilters.fields.priority!.options.map((o) => o.value)).toEqual([
      "all",
      "low",
      "medium",
      "high",
      "urgent",
    ]);
    expect(issueFilters.parseUrl("/projects/p-1/issues?priority=urgent&q=crash")).toEqual({
      search: "crash",
      status: "all",
      priority: "urgent",
    });

    // Base 3-value filter URL decoder rejects "urgent" and falls back to "all"
    const baseFilters = basePulse.filters("issues", {
      priority: { all: true },
    });
    expect(baseFilters.parseUrl("/?priority=urgent")).toEqual({ priority: "all" });
  });

  it("enforces private-by-default: adding private DB column internalNotes changes NONE of the public contracts", () => {
    const priorities = ["low", "medium", "high", "urgent"] as const;
    const { pulse: withoutPrivate } = configurePulse(priorities, { includePrivateColumn: false });
    const { pulse: withPrivate } = configurePulse(priorities, { includePrivateColumn: true });

    // 1. Absent from published fields metadata
    expect("internalNotes" in withPrivate.fields.issues).toBe(false);
    expect(Object.keys(withPrivate.fields.issues)).toEqual(Object.keys(withoutPrivate.fields.issues));

    // 2. Absent from schemas.select / insert / create / patch and REJECTED if supplied
    expect(withPrivate.schemas.issues.select.fields).not.toContain("internalNotes");
    expect(withPrivate.schemas.issues.insert.fields).not.toContain("internalNotes");
    expect(withPrivate.schemas.issues.create.fields).not.toContain("internalNotes");
    expect(withPrivate.schemas.issues.patch.fields).not.toContain("internalNotes");

    const createWithPrivate = withPrivate.schemas.issues.create.validate({
      title: "Valid title",
      priority: "high",
      internalNotes: "top secret",
    });
    expect(createWithPrivate.ok).toBe(false);
    if (!createWithPrivate.ok) {
      expect(createWithPrivate.fieldErrors.internalNotes).toMatch(/unpublished/i);
    }

    const patchWithPrivate = withPrivate.schemas.issues.patch.validate({
      title: "Valid title",
      internalNotes: "top secret",
    });
    expect(patchWithPrivate.ok).toBe(false);

    // 3. Forms reject private columns at definition time and strip them on decode
    expect(() =>
      withPrivate.form("issues", {
        name: "badCreate",
        mode: "create",
        fields: ["title", "internalNotes"] as any,
      }),
    ).toThrow(/internalNotes.*publish\.create/i);

    expect(() =>
      withPrivate.form("issues", {
        name: "badEdit",
        mode: "edit",
        fields: ["internalNotes"] as any,
      }),
    ).toThrow(/internalNotes.*publish\.patch/i);

    const quickCreate = withPrivate.form("issues", {
      name: "issue",
      mode: "create",
      fields: { title: true, priority: true },
      context: ["projectId"],
    });
    const decoded = quickCreate.decode({
      title: "  Clean title  ",
      priority: "urgent",
      internalNotes: "MUST NOT LEAK",
      status: "done",
    });
    expect(decoded).toEqual({ title: "Clean title", priority: "urgent" });
    expect("internalNotes" in decoded).toBe(false);
    expect("status" in decoded).toBe(false);

    // 4. Filters and grids reject private columns
    expect(() =>
      withPrivate.filters("issues", {
        internalNotes: true,
      } as any),
    ).toThrow(/internalNotes.*publish\.filter/i);

    expect(() =>
      withPrivate.grid("issues", {
        columns: { internalNotes: true } as any,
      }),
    ).toThrow(/internalNotes.*publish\.read/i);

    // 5. Build-time compiler: shared & browser artifacts are BYTE-FOR-BYTE IDENTICAL
    // and contain ZERO mention of internalNotes / internal_notes; server retains it!
    const artifactsWithout = compileDrizzleArtifacts(withoutPrivate);
    const artifactsWith = compileDrizzleArtifacts(withPrivate);

    expect(artifactsWith.shared).toBe(artifactsWithout.shared);
    expect(artifactsWith.browser).toBe(artifactsWithout.browser);
    expect(artifactsWith.shared).not.toContain("internalNotes");
    expect(artifactsWith.shared).not.toContain("internal_notes");
    expect(artifactsWith.browser).not.toContain("internalNotes");
    expect(artifactsWith.browser).not.toContain("internal_notes");
    expect(artifactsWith.server).toContain("internal_notes");
    expect(artifactsWith.manifest.privateColumnsOmitted.issues).toEqual(["internalNotes"]);
  });
});

// ---------------------------------------------------------------------------
// 2. STRUCTURAL NORMALIZATION, PERSISTENCE & LAZY COLLECTIONS
// ---------------------------------------------------------------------------

describe("Follow-up 7: structural normalization, SQLite persistence & collections", () => {
  const openDbs: DatabaseSync[] = [];
  afterEach(() => {
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close();
      } catch {
        /* ignore */
      }
    }
  });

  it("normalizes DB vs TS names, non-id numeric keys, nullability, literal/SQL/fn defaults without calling defaultFn, FKs, and generated columns", () => {
    const defaultFnSpy = vi.fn(() => {
      throw new Error("defaultFn MUST NOT be evaluated during schema discovery!");
    });

    interface NumericItemRow {
      code: number;
      label: string;
      count: number;
      active: boolean;
      emptyText: string;
      notes: string | null;
      meta: Record<string, unknown> | null;
      computedSlug: string;
      createdAt: string;
    }

    const itemsTable = makeTypedTable<NumericItemRow>()("items", {
      code: makeCol<number, true>({
        name: "item_code",
        sqlType: "integer",
        dataType: "number",
        columnType: "SQLiteInteger",
        primary: true,
        notNull: true,
      }),
      label: makeCol<string>({
        name: "label",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
      count: makeCol<number>({
        name: "count",
        sqlType: "integer",
        dataType: "number",
        columnType: "SQLiteInteger",
        notNull: true,
        default: 0,
      }),
      active: makeCol<boolean>({
        name: "is_active",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
        default: false,
      }),
      emptyText: makeCol<string>({
        name: "empty_text",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        default: "",
      }),
      notes: makeCol<string | null>({
        name: "notes",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: false,
      }),
      meta: makeCol<Record<string, unknown> | null>({
        name: "meta_json",
        sqlType: "text",
        dataType: "json",
        columnType: "SQLiteTextJson",
        notNull: false,
      }),
      computedSlug: makeCol<string>({
        name: "computed_slug",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        generated: { as: "lower(label)", type: "stored" },
      }),
      createdAt: makeCol<string>({
        name: "created_at",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        defaultFn: defaultFnSpy,
      }),
    });

    const model = fromDrizzle({ items: itemsTable });
    expect(defaultFnSpy).not.toHaveBeenCalled();

    const entity = model.entities.items;
    expect(entity.tableName).toBe("items");
    expect(entity.keyColumn).toBe("code");
    expect(entity.keyKind).toBe("number");
    expect(entity.columnsByKey.get("code")?.columnName).toBe("item_code");
    expect(entity.columnsByKey.get("active")?.columnName).toBe("is_active");
    expect(entity.columnsByKey.get("meta")?.kind).toBe("json");
    expect(entity.columnsByKey.get("computedSlug")?.generated).toBe(true);
    expect(entity.columnsByKey.get("computedSlug")?.readOnly).toBe(true);

    // Preserves exact 0, false, "" literals; dynamic defaultFn has provenance "fn" and undefined defaultValue
    expect(entity.columnsByKey.get("count")?.defaultProvenance).toBe("literal");
    expect(entity.columnsByKey.get("count")?.defaultValue).toBe(0);
    expect(entity.columnsByKey.get("active")?.defaultProvenance).toBe("literal");
    expect(entity.columnsByKey.get("active")?.defaultValue).toBe(false);
    expect(entity.columnsByKey.get("emptyText")?.defaultProvenance).toBe("literal");
    expect(entity.columnsByKey.get("emptyText")?.defaultValue).toBe("");
    expect(entity.columnsByKey.get("createdAt")?.defaultProvenance).toBe("fn");
    expect(entity.columnsByKey.get("createdAt")?.defaultValue).toBeUndefined();

    // Rejects exposing generated column in publish.create / publish.patch
    expect(() =>
      model.configure({
        entities: {
          items: {
            publish: { create: ["label", "computedSlug"] },
          },
        },
      }),
    ).toThrow(/generated\/read-only.*computedSlug/i);

    const configured = model.configure({
      entities: {
        items: {
          publish: {
            read: ["code", "label", "count", "active", "emptyText", "notes", "meta", "computedSlug", "createdAt"],
            create: ["label", "count", "active", "emptyText", "notes"],
            patch: ["label", "count", "active", "notes"],
          },
        },
      },
    });

    expect(defaultFnSpy).not.toHaveBeenCalled();

    // Preserves exact 0, false, "" in published field metadata
    expect(configured.fields.items.count.defaultValue).toBe(0);
    expect(configured.fields.items.active.defaultValue).toBe(false);
    expect(configured.fields.items.emptyText.defaultValue).toBe("");

    // KeyOf preserves numeric identity!
    type ItemKey = KeyOf<typeof configured.tables.items>;
    const numericKey: ItemKey = 42;
    expect(numericKey).toBe(42);

    // SQLite persistence round-trip for boolean, integer, JSON, and DB-vs-TS column names with ZERO casts!
    const sqlite = new DatabaseSync(":memory:");
    openDbs.push(sqlite);
    const repo = configured.persistence.createSqlite(sqlite, { autoMigrate: true });
    repo.persist([
      {
        table: "items",
        op: "insert",
        key: "42",
        row: {
          code: 42,
          label: "Widget",
          count: 0,
          active: false,
          emptyText: "",
          notes: null,
          meta: { tags: ["a", "b"], nested: true },
          computedSlug: "widget",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]);

    const loaded = repo.loadInitial();
    const row = loaded.items[0]!;
    expect(row.code).toBe(42);
    expect(row.count).toBe(0);
    expect(row.active).toBe(false);
    expect(row.emptyText).toBe("");
    expect(row.notes).toBeNull();
    expect(row.meta).toEqual({ tags: ["a", "b"], nested: true });

    // Also works directly with standalone `createSqlitePersistence(sqlite, configured.persistence.bindings)`
    const sqlite2 = new DatabaseSync(":memory:");
    openDbs.push(sqlite2);
    const rawRepo = createSqlitePersistence(sqlite2, configured.persistence.bindings, { autoMigrate: true });
    rawRepo.persist([
      {
        table: "items",
        op: "insert",
        key: "7",
        row: {
          code: 7,
          label: "Bolt",
          count: 3,
          active: true,
          emptyText: "",
          notes: "ok",
          meta: { ok: 1 },
          computedSlug: "bolt",
          createdAt: "2026-01-02T00:00:00.000Z",
        },
      },
    ]);
    expect(rawRepo.loadInitial().items?.[0]?.active).toBe(true);
  });

  it("extracts unambiguous projects -> issues -> comments relationships and marks SQL defaults", () => {
    const spy = vi.fn(() => "should-not-run");
    const { model } = configurePulse(["low", "medium", "high"] as const, {
      dynamicDefaultSpy: spy,
    });
    expect(spy).not.toHaveBeenCalled();

    // SQL expression default on projects.createdAt is marked "sql"
    expect(model.entities.projects.columnsByKey.get("createdAt")?.defaultProvenance).toBe("sql");
    expect(model.entities.projects.columnsByKey.get("createdAt")?.defaultValue).toBe("sql");

    // projects -> issues -> comments relations
    expect(model.relations.projects.issues).toMatchObject({
      cardinality: "many",
      direction: "inverse",
      fromEntity: "projects",
      fromColumn: "id",
      toEntity: "issues",
      toColumn: "projectId",
    });
    expect(model.relations.issues.project).toMatchObject({
      cardinality: "one",
      direction: "outgoing",
      fromEntity: "issues",
      fromColumn: "projectId",
      toEntity: "projects",
      toColumn: "id",
    });
    expect(model.relations.issues.comments).toMatchObject({
      cardinality: "many",
      direction: "inverse",
      fromEntity: "issues",
      fromColumn: "id",
      toEntity: "comments",
      toColumn: "issueId",
    });
    expect(model.relations.comments.issue).toMatchObject({
      cardinality: "one",
      direction: "outgoing",
      fromEntity: "comments",
      fromColumn: "issueId",
      toEntity: "issues",
      toColumn: "id",
    });
  });

  it("rejects missing and composite primary keys with schema path unless reversible key codec is supplied", () => {
    interface MembershipRow {
      userId: string;
      orgId: string;
      role: string;
    }

    const membershipsTable = makeTable<MembershipRow>(
      "memberships",
      {
        userId: makeCol<string>({
          name: "user_id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
        orgId: makeCol<string>({
          name: "org_id",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
        role: makeCol<string>({
          name: "role",
          sqlType: "text",
          dataType: "string",
          columnType: "SQLiteText",
          notNull: true,
        }),
      },
      { compositePrimaryKey: ["userId", "orgId"] },
    );

    const noPkTable = makeTable<{ name: string }>("ephemeral_logs", {
      name: makeCol<string>({
        name: "name",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
    });

    // Rejects composite PK with actionable schema path
    expect(() => fromDrizzle({ memberships: membershipsTable })).toThrow(
      /schema\.memberships.*composite primary key \[userId, orgId\]/i,
    );

    // Rejects missing PK with actionable schema path (never silently falls back to "id"!)
    expect(() => fromDrizzle({ logs: noPkTable })).toThrow(
      /schema\.logs.*no primary key/i,
    );

    // Accepts explicit reversible key codec escape hatch!
    const withCodec = fromDrizzle(
      { memberships: membershipsTable },
      {
        keys: {
          memberships: {
            encode: (row) => `${row.orgId}:${row.userId}`,
            decode: (key) => {
              const [orgId, userId] = String(key).split(":");
              return { orgId, userId };
            },
          },
        },
      },
    );

    expect(withCodec.entities.memberships.primaryKeys).toEqual(["userId", "orgId"]);
    expect(
      withCodec.entities.memberships.keyCodec?.encode({
        userId: "u-1",
        orgId: "o-9",
        role: "admin",
      }),
    ).toBe("o-9:u-1");
    expect(withCodec.entities.memberships.keyCodec?.decode("o-9:u-1")).toEqual({
      orgId: "o-9",
      userId: "u-1",
    });
  });

  it("derives lazy SSR-safe collections via collectionFromDrizzle and pulse.collections without eager I/O", () => {
    const sourceFactorySpy = vi.fn(({ id, getKey }: { id: string; getKey: (r: any) => string }) => ({
      id,
      getKey,
      sync: { sync: () => {} },
    }));

    const { schema, pulse } = configurePulse(["low", "medium", "high"] as const);
    const lazyCol = collectionFromDrizzle(schema.issues, {
      id: "offline:issues",
      source: sourceFactorySpy,
    });

    // Zero eager invocation during definition (SSR-safe!)
    expect(sourceFactorySpy).not.toHaveBeenCalled();
    expect(lazyCol.id).toBe("offline:issues");
    expect(pulse.collections.issues.id).toBe("issues");
  });
});

// ---------------------------------------------------------------------------
// 3. HEADLESS FORM LIFECYCLE CORPUS & NATIVE POST HANDLER
// ---------------------------------------------------------------------------

describe("Follow-up 7: headless form lifecycle corpus & native POST handler", () => {
  const priorities = ["low", "medium", "high", "urgent"] as const;

  it("enforces title length corpus (2/3/140/141 chars after trim), invalid priority, missing priority default, and partial reset", async () => {
    const { pulse } = configurePulse(priorities);
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: {
        title: { label: "Issue title", placeholder: "New issue title..." },
        priority: true,
      },
      context: ["projectId"],
      reset: { title: "" },
    });

    const submittedPayloads: Array<{ input: unknown; context: unknown }> = [];
    const form = createForm(quickCreate, {
      context: { projectId: () => "p-core" },
      submit: async ({ input, context }) => {
        submittedPayloads.push({ input, context });
        return { id: "i-new", ...input, ...context };
      },
    });

    // Default priority initialized from literal default ("medium")
    expect(form.fields.priority.value()).toBe("medium");

    // 2 chars after trim -> rejected
    form.fields.title.set("  ab  ");
    let res = await form.submit();
    expect(res.ok).toBe(false);
    expect(form.fields.title.error()).toMatch(/at least 3/i);

    // 141 chars after trim -> rejected
    form.fields.title.set(`  ${"x".repeat(141)}  `);
    res = await form.submit();
    expect(res.ok).toBe(false);
    expect(form.fields.title.error()).toMatch(/140 characters or fewer/i);

    // Invalid priority -> rejected
    form.fields.title.set("Valid title");
    form.fields.priority.set("invalid" as any);
    res = await form.submit();
    expect(res.ok).toBe(false);
    expect(form.fields.priority.error()).toMatch(/invalid priority/i);

    // 3 chars after trim + valid priority "urgent" -> accepted, trimmed, and partial reset keeps "urgent"!
    form.fields.title.set("  abc  ");
    form.fields.priority.set("urgent");
    res = await form.submit();
    expect(res.ok).toBe(true);
    expect(submittedPayloads[0]).toEqual({
      input: { title: "abc", priority: "urgent" },
      context: { projectId: "p-core" },
    });
    // Reset cleared title ONLY, preserving chosen priority!
    expect(form.fields.title.value()).toBe("");
    expect(form.fields.priority.value()).toBe("urgent");

    // 140 chars after trim -> accepted
    const maxTitle = "y".repeat(140);
    form.fields.title.set(`  ${maxTitle}  `);
    res = await form.submit();
    expect(res.ok).toBe(true);
    expect(submittedPayloads[1]?.input).toEqual({ title: maxTitle, priority: "urgent" });

    // Missing priority in raw decode applies literal default "medium"
    const missingPriorityValidation = quickCreate.validate({ title: "  Has default priority  " });
    expect(missingPriorityValidation.ok).toBe(true);
    if (missingPriorityValidation.ok) {
      expect(missingPriorityValidation.value).toEqual({
        title: "Has default priority",
        priority: "medium",
      });
    }
  });

  it("guards against duplicate concurrent submits and prevents delayed completion from clobbering newer draft or switched project", async () => {
    const { pulse } = configurePulse(priorities);
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: { title: true, priority: true },
      context: ["projectId"],
      reset: { title: "" },
    });

    // 1. Draft revision guard + duplicate submit guard
    let resolveFirst!: (val: unknown) => void;
    const submitSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    let activeProjectId = "p-core";
    const form = createForm(quickCreate, {
      context: { projectId: () => activeProjectId },
      submit: submitSpy,
    });

    form.fields.title.set("First issue");
    const firstPromise = form.submit();
    expect(form.pending()).toBe(true);

    // Concurrent duplicate submit is skipped!
    const dupRes = await form.submit();
    expect(dupRes).toMatchObject({ ok: false, skipped: true, reason: "pending" });
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // User starts typing a brand-new draft while first request is still in flight
    form.fields.title.set("Newer draft in progress");
    resolveFirst({ id: "i-1" });
    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(true);
    expect(form.pending()).toBe(false);
    // Newer draft MUST NOT be cleared!
    expect(form.fields.title.value()).toBe("Newer draft in progress");

    // 2. Switched project context guard
    let resolveSecond!: (val: unknown) => void;
    const form2 = createForm(quickCreate, {
      context: { projectId: () => activeProjectId },
      submit: () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
    });

    form2.fields.title.set("Project core issue");
    const secondPromise = form2.submit();

    // User switches project before request settles
    activeProjectId = "p-sync";
    resolveSecond({ id: "i-2" });
    const secondRes = await secondPromise;
    expect(secondRes.ok).toBe(true);
    expect(secondRes.ok && secondRes.context).toEqual({ projectId: "p-core" });
    // Because context changed while in flight, form2 must NOT reset!
    expect(form2.fields.title.value()).toBe("Project core issue");
  });

  it("generates unique instance-scoped IDs for two copies on one SSR page, exposes contextInputs, and handles native POST via createFormHandler", async () => {
    const { pulse } = configurePulse(priorities, { includePrivateColumn: true });
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: {
        title: { label: "Issue title", placeholder: "New issue..." },
        priority: true,
      },
      context: ["projectId"],
      reset: { title: "" },
    });

    // Two copies on one SSR page never collide
    const copyA = createForm(quickCreate, { context: { projectId: "p-core" } });
    const copyB = createForm(quickCreate, { context: { projectId: "p-sync" } });
    expect(copyA.id).not.toBe(copyB.id);
    expect(copyA.fields.title.id).not.toBe(copyB.fields.title.id);
    expect(copyA.fields.title.errorId).not.toBe(copyB.fields.title.errorId);
    expect(copyA.contextInputs()).toEqual([
      { type: "hidden", name: "projectId", value: "p-core" },
    ]);

    // Wire quickCreate.handler(...) into real createFormHandler + IvmServer
    const server = createServer({
      tables: Object.values(pulse.tables),
      views: [],
      initialData: { projects: [], issues: [], comments: [] },
    });

    const submittedOnServer: Array<{ input: unknown; context: unknown }> = [];
    const formHandler = createFormHandler(server, {
      forms: {
        issue: quickCreate.handler({
          resolveContext: async ({ context }) => ({
            projectId: context.projectId === "p-core" ? "p-core" : "p-fallback",
            authorized: true,
          }),
          submit: async ({ input, context, server: srv }) => {
            submittedOnServer.push({ input, context });
            const row = {
              id: "i-post-1",
              projectId: context.projectId,
              key: "CORE-901",
              title: input.title,
              description: null,
              priority: input.priority,
              status: "backlog" as const,
              done: false,
              assignee: "Ada",
              createdAt: "2026-01-01T00:00:00.000Z",
            };
            srv.insert(pulse.tables.issues, row);
            return row;
          },
          redirectTo: (result) => `/projects/${result.projectId}/issues`,
        }),
      },
    });

    // 1. Valid native POST -> 303 See Other redirect, private field stripped, missing priority defaulted!
    const okReq = new Request("http://localhost/api/uivm/form/issue", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        projectId: "p-core",
        title: "  Native POST issue  ",
        internalNotes: "UNTRUSTED PRIVATE FIELD",
      }).toString(),
    });
    const okRes = await formHandler.handle(okReq);
    expect(okRes.status).toBe(303);
    expect(okRes.headers.get("location")).toBe("/projects/p-core/issues");
    expect(submittedOnServer).toEqual([
      {
        input: { title: "Native POST issue", priority: "medium" },
        context: { projectId: "p-core", authorized: true },
      },
    ]);

    // 2. Invalid native POST with JSON negotiation -> 400 with canonical structured field issues!
    const badReq = new Request("http://localhost/api/uivm/form/issue", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        projectId: "p-core",
        title: " x ",
        priority: "not-a-priority",
      }).toString(),
    });
    const badRes = await formHandler.handle(badReq);
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as {
      ok: boolean;
      error: { _tag: string; issues: Array<{ path?: string; message: string }> };
    };
    expect(badBody.ok).toBe(false);
    expect(badBody.error._tag).toBe("IvmValidationError");
    const issuePaths = badBody.error.issues.map((i) => i.path);
    expect(issuePaths).toContain("title");
    expect(issuePaths).toContain("priority");
  });

  it("handles absent checkboxes, hidden+checkbox repeated names, and blank-vs-null semantics cleanly", () => {
    interface PrefsRow {
      id: string;
      notify: boolean;
      nickname: string | null;
    }
    const prefsTable = makeTable<PrefsRow>("prefs", {
      id: makeCol<string, true>({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      notify: makeCol<boolean>({
        name: "notify",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
        default: true,
      }),
      nickname: makeCol<string | null>({
        name: "nickname",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: false,
      }),
    });

    const configured = fromDrizzle({ prefs: prefsTable }).configure({
      entities: {
        prefs: {
          fields: { nickname: { trim: true } },
          publish: {
            read: ["id", "notify", "nickname"],
            create: ["notify", "nickname"],
            patch: ["notify", "nickname"],
          },
        },
      },
    });

    const editPrefs = configured.form("prefs", {
      name: "editPrefs",
      mode: "edit",
      fields: ["notify", "nickname"],
    });

    // Absent checkbox on native form POST -> false; blank nullable string -> null
    expect(editPrefs.decode({ nickname: "   " }, { nativeForm: true })).toEqual({
      notify: false,
      nickname: null,
    });

    // Hidden "false" + checked checkbox "on" -> true
    expect(
      editPrefs.decode({ notify: ["false", "on"], nickname: "  Ada  " }, { nativeForm: true }),
    ).toEqual({
      notify: true,
      nickname: "Ada",
    });
  });

  it("keeps fields named submit/error/reset under form.fields without shadowing form methods and exposes accessible attrs()", async () => {
    interface ReservedNamesRow {
      id: string;
      submit: string;
      error: string;
      reset: boolean;
    }
    const reservedTable = makeTable<ReservedNamesRow>("reserved", {
      id: makeCol<string, true>({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      submit: makeCol<string>({
        name: "submit",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
      }),
      error: makeCol<string>({
        name: "error",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        default: "",
      }),
      reset: makeCol<boolean>({
        name: "reset",
        sqlType: "integer",
        dataType: "boolean",
        columnType: "SQLiteBoolean",
        notNull: true,
        default: false,
      }),
    });

    const configured = fromDrizzle({ reserved: reservedTable }).configure({
      entities: {
        reserved: {
          fields: { submit: { trim: true, minLength: 2, placeholder: "Label" } },
          publish: { read: ["id", "submit", "error", "reset"], create: ["submit", "error", "reset"] },
        },
      },
    });

    const def = configured.form("reserved", {
      name: "reservedForm",
      mode: "create",
      fields: ["submit", "error", "reset"],
    });
    const form = createForm(def);

    expect(typeof form.submit).toBe("function");
    expect(typeof form.reset).toBe("function");
    expect(typeof form.error).toBe("function");
    expect(form.fields.submit.name).toBe("submit");
    expect(form.fields.reset.control).toBe("checkbox");

    // Accessible attrs reflect error state & constraints
    form.fields.submit.set("a");
    const bad = await form.submit();
    expect(bad.ok).toBe(false);
    const submitAttrs = form.fields.submit.attrs();
    expect(submitAttrs["aria-invalid"]).toBe("true");
    expect(submitAttrs["aria-describedby"]).toBe(form.fields.submit.errorId);
    expect(submitAttrs.minLength).toBe(2);
    expect(submitAttrs.placeholder).toBe("Label");
  });
});

// ---------------------------------------------------------------------------
// 4. FILTERS, URL ROUND-TRIP, GRID, TANSTACK COLUMNS, RESOURCE & COMPILER
// ---------------------------------------------------------------------------

describe("Follow-up 7: filters, URL safety, headless grid, toTanStackColumns, resource & compiler", () => {
  it("supports URL round-trip with defineUrlState, invalid URL fallback, local matching, and 'all' enum collision safety", () => {
    const priorities = ["low", "medium", "high", "urgent"] as const;
    const { pulse } = configurePulse(priorities);
    const issueFilters = pulse.filters("issues", {
      search: { fields: ["title", "key"], urlKey: "q" },
      status: { all: true },
      priority: { all: true },
    });

    // Direct integration with defineUrlState!
    const filterSingleton = localSingleton("issueFilters", { ...issueFilters.defaults });
    const urlState = defineUrlState(filterSingleton, {
      query: issueFilters.urlQuery,
      history: "replace",
    });

    expect(urlState.parse("/projects/p-core/issues?q=sync&priority=urgent&status=in_progress")).toEqual({
      search: "sync",
      priority: "urgent",
      status: "in_progress",
    });

    // Invalid URL values fall back safely to defaults
    expect(urlState.parse("/projects/p-core/issues?priority=bogus&status=unknown")).toEqual({
      search: "",
      priority: "all",
      status: "all",
    });

    // Clean default elision on format
    expect(urlState.format({ search: "", priority: "all", status: "all" }, "/issues")).toBe("/issues");
    expect(urlState.format({ search: "crash", priority: "urgent", status: "all" }, "/issues")).toBe(
      "/issues?q=crash&priority=urgent",
    );

    // Reactive createFilters + MemoryUrlAdapter bidirectional sync
    const urlAdapter = createMemoryUrlAdapter("/issues?priority=urgent");
    const filters = createFilters(issueFilters, {
      syncUrl: true,
      urlAdapter,
      history: "push",
    });

    expect(filters.priority.value()).toBe("urgent");
    expect(filters.isDefault()).toBe(false);

    filters.search.set("CORE-101");
    expect(urlAdapter.getUrl()).toBe("/issues?q=CORE-101&priority=urgent");

    const rows = [
      { id: "1", projectId: "p-core", key: "CORE-101", title: "Fix urgent bug", description: null, priority: "urgent" as const, status: "backlog" as const, done: false, assignee: "Ada", createdAt: "" },
      { id: "2", projectId: "p-core", key: "CORE-102", title: "Low task", description: null, priority: "low" as const, status: "done" as const, done: true, assignee: "Ada", createdAt: "" },
    ];
    expect(filters.filterRows(rows).map((r) => r.id)).toEqual(["1"]);

    // Back/Forward restores filter state
    urlAdapter.back();
    expect(filters.search.value()).toBe("");
    expect(filters.priority.value()).toBe("urgent");
    filters.dispose();

    // "all" enum collision safety!
    const scopes = ["all", "team", "personal"] as const;
    const scopeTable = makeTable<{ id: string; scope: (typeof scopes)[number] }>("views", {
      id: makeCol<string, true>({
        name: "id",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        primary: true,
        notNull: true,
      }),
      scope: makeCol<(typeof scopes)[number]>({
        name: "scope",
        sqlType: "text",
        dataType: "string",
        columnType: "SQLiteText",
        notNull: true,
        enumValues: scopes,
      }),
    });

    const scopeModel = fromDrizzle({ views: scopeTable }).configure({
      entities: {
        views: {
          publish: { read: ["id", "scope"], filter: ["scope"] },
        },
      },
    });

    // Automatic collision-free sentinel "__all__" when enum already has member "all"!
    const autoSafeFilters = scopeModel.filters("views", {
      scope: { all: true },
    });
    expect(autoSafeFilters.fields.scope!.allValue).toBe("__all__");
    expect(autoSafeFilters.defaults.scope).toBe("__all__");
    expect(autoSafeFilters.fields.scope!.options.map((o) => o.value)).toEqual([
      "__all__",
      "all",
      "team",
      "personal",
    ]);
    // Filtering by real enum value "all" matches ONLY rows with scope === "all"!
    expect(autoSafeFilters.matches({ id: "1", scope: "all" }, { scope: "all" })).toBe(true);
    expect(autoSafeFilters.matches({ id: "2", scope: "team" }, { scope: "all" })).toBe(false);
    // Filtering by sentinel "__all__" matches everything!
    expect(autoSafeFilters.matches({ id: "2", scope: "team" }, { scope: "__all__" })).toBe(true);

    // Explicit colliding sentinel throws actionable error
    expect(() =>
      scopeModel.filters("views", {
        scope: { all: "all" },
      }),
    ).toThrow(/collides with an existing enum member/i);
  });

  it("derives headless grid, toTanStackColumns, defineResource (no auto-delete), and createClient", () => {
    const priorities = ["low", "medium", "high", "urgent"] as const;
    const { pulse } = configurePulse(priorities);

    const statusBadge = (status: string) => `[${status}]`;
    const issueGrid = pulse.grid("issues", {
      columns: {
        key: { label: "Issue", editable: false },
        title: { editable: true },
        status: { render: statusBadge },
        priority: { editable: true, control: "select" },
      },
      hiddenDeps: ["projectId"],
      selectable: true,
      pagination: 50,
    });

    expect(issueGrid.requiredProjection).toEqual(["id", "key", "title", "status", "priority", "projectId"]);
    expect(issueGrid.editableFields).toEqual(["title", "priority"]);
    expect(issueGrid.sortableFields).toEqual(["priority"]);
    expect(issueGrid.hiddenDeps).toEqual(["projectId"]);
    expect(issueGrid.pagination).toBe(50);

    // Loaded-row selection is explicitly scoped
    const selection = issueGrid.createSelection();
    expect(selection.scope).toBe("loaded");
    selection.toggle("i-1");
    expect(selection.isSelected("i-1")).toBe(true);
    expect(selection.selectedKeys()).toEqual(["i-1"]);
    selection.clear();
    expect(selection.selectedKeys()).toEqual([]);

    // Inline cell validation reuses entity rules
    expect(issueGrid.validateCell("title", "ab").ok).toBe(false);
    expect(issueGrid.validateCell("priority", "urgent").ok).toBe(true);
    expect(issueGrid.validateCell("status", "done").ok).toBe(false); // not in publish.patch!

    // Rejects editable on non-patchable field and sortable on non-sortable field
    expect(() =>
      pulse.grid("issues", { columns: { status: { editable: true } } }),
    ).toThrow(/status.*publish\.patch/i);
    expect(() =>
      pulse.grid("issues", { columns: { title: { sortable: true } } }),
    ).toThrow(/title.*publish\.sort/i);

    // toTanStackColumns produces TanStack Table v8-compatible ColumnDefs with zero runtime dep
    const tsCols = toTanStackColumns(issueGrid);
    expect(tsCols.map((c) => c.id)).toEqual(["key", "title", "status", "priority"]);
    expect(tsCols[0]!.header).toBe("Issue");
    expect(tsCols[3]!.enableSorting).toBe(true);
    expect(tsCols[3]!.meta.options.map((o) => o.value)).toEqual(["low", "medium", "high", "urgent"]);
    expect(tsCols[1]!.accessorFn({ title: "Hello" } as any)).toBe("Hello");

    // defineResource composes cleanly and NEVER auto-publishes delete
    const quickCreate = pulse.form("issues", {
      name: "issue",
      mode: "create",
      fields: ["title", "priority"],
      context: ["projectId"],
    });
    const editIssue = pulse.form("issues", {
      name: "editIssue",
      mode: "edit",
      fields: ["title", "description", "priority"],
      context: ["id"],
    });
    const issueFilters = pulse.filters("issues", {
      status: { all: true },
      priority: { all: true },
    });

    const issuesResource = defineResource(pulse.tables.issues, {
      list: { grid: issueGrid, filters: issueFilters },
      create: quickCreate,
      edit: editIssue,
      detail: { fields: ["description", "assignee"] },
    });

    expect(issuesResource.entity).toBe("issues");
    expect(issuesResource.capabilities).toEqual({
      list: true,
      create: true,
      edit: true,
      detail: true,
      delete: false,
    });
    expect(issuesResource.projection).toContain("projectId");
    expect(issuesResource.projection).toContain("description");

    const customized = issuesResource.withOverride({
      policies: { requireContext: ["projectId"] },
    });
    expect(customized.policies.requireContext).toEqual(["projectId"]);
    expect(customized.capabilities.delete).toBe(false);

    // pulse.createClient convenience delegates cleanly to createDb(tables)
    const wire = createInMemoryTransport();
    const server = createServer({
      transport: wire.server,
      tables: Object.values(pulse.tables),
      views: [],
      initialData: { projects: [], issues: [], comments: [] },
    });
    const client = pulse.createClient({
      transport: wire.client,
      views: [],
    });
    expect(typeof client.db.issues.insert).toBe("function");
    expect(typeof client.db.projects.insert).toBe("function");
    client.dispose();
  });

  it("emits byte-for-byte deterministic { server, shared, browser } compiler artifacts regardless of object insertion order", () => {
    const priorities = ["low", "medium", "high", "urgent"] as const;
    const schemaA = buildPulseSchema(priorities, { includePrivateColumn: true });
    // Reverse entity insertion order in schemaB!
    const schemaB = {
      comments: schemaA.comments,
      issues: schemaA.issues,
      projects: schemaA.projects,
    };

    const publishIssues = {
      read: ["id", "projectId", "key", "title", "priority", "status"] as const,
      create: ["title", "priority"] as const,
      patch: ["title", "priority"] as const,
      filter: ["status", "priority"] as const,
      sort: ["priority", "id"] as const,
    };

    const confA = fromDrizzle(schemaA).configure({
      entities: {
        projects: { publish: { read: ["id", "name"] } },
        issues: {
          fields: { title: { trim: true, minLength: 3, maxLength: 140 } },
          publish: publishIssues,
        },
        comments: { publish: { read: ["id", "body"] } },
      },
    });

    const confB = fromDrizzle(schemaB).configure({
      entities: {
        comments: { publish: { read: ["id", "body"] } },
        issues: {
          fields: { title: { maxLength: 140, minLength: 3, trim: true } },
          publish: {
            sort: ["id", "priority"],
            filter: ["priority", "status"],
            patch: ["priority", "title"],
            create: ["priority", "title"],
            read: ["status", "priority", "title", "key", "projectId", "id"],
          },
        },
        projects: { publish: { read: ["name", "id"] } },
      },
    });

    const outA = compileDrizzleArtifacts(confA);
    const outB = compileDrizzleArtifacts(confB);

    expect(outA.server).toBe(outB.server);
    expect(outA.shared).toBe(outB.shared);
    expect(outA.browser).toBe(outB.browser);

    // Private column & SQL bindings stay strictly server-only
    expect(outA.server).toContain("internal_notes");
    expect(outA.server).toContain("sqlType");
    expect(outA.shared).not.toContain("internal_notes");
    expect(outA.shared).not.toContain("sqlType");
    expect(outA.browser).not.toContain("internal_notes");
    expect(outA.browser).not.toContain("sqlType");
  });
});
