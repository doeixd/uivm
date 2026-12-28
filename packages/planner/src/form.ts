/**
 * First-class progressively enhanced HTTP form handler (`createFormHandler`).
 *
 * Server-only helper — accepts native HTML `<form method="post">` submissions
 * (returning `303 See Other` redirects or custom `onError` responses) as well
 * as enhanced `Accept: application/json` requests, reusing the exact same
 * `Table` schemas/validators/authorization and `ActionImpl` handlers as live
 * UIVM RPC writes.
 */
import {
  IvmAuthError,
  IvmValidationError,
  isIvmAuthError,
  isIvmConflictError,
  isIvmNotFoundError,
  isIvmValidationError,
  type ValidationIssue,
} from "@doeixd/uivm-core";
import { validateActionSchema, type ActionImpl } from "./action.js";
import { applyTableDefaults, getTableMeta, validateTableRow, type Table } from "./query.js";
import type { IvmServer } from "./server.js";

export type FormFields = Readonly<Record<string, string | readonly string[]>>;

export interface FormHandlerEntry<Row extends object = any> {
  readonly table?: Table<Row, "server", any>;
  readonly action?: ActionImpl<any, any>;
  readonly parse?: (fields: FormFields, req: Request) => unknown | Promise<unknown>;
  readonly redirectTo?: string | ((result: any, fields: FormFields, req: Request) => string);
  readonly onError?: (error: unknown, fields: FormFields, req: Request) => Response | Promise<Response>;
  /** Trim string values (and string array elements) on table forms without custom `parse`. Defaults to `true`. */
  readonly trim?: boolean;
  /** Fall back empty string `""` inputs to `table.defaults` when a default exists for that key. Defaults to `true` on table forms without custom `parse`. */
  readonly emptyAsUndefined?: boolean;
}

export interface FormHandlerOptions {
  readonly basePath?: string;
  readonly getSession?: (req: Request) => unknown | Promise<unknown>;
  /** Default string trimming behavior for table forms without custom `parse`. Defaults to `true`. */
  readonly trim?: boolean;
  /** Default empty-string-to-default fallback behavior for table forms without custom `parse`. Defaults to `true`. */
  readonly emptyAsUndefined?: boolean;
  readonly forms: Readonly<
    Record<string, FormHandlerEntry | Table<any, "server", any> | ActionImpl<any, any>>
  >;
}

export interface FormHandler {
  readonly basePath: string;
  matches(req: Request): boolean;
  handle(req: Request): Promise<Response>;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_SCHEME_RE = /^https?:\/\//i;

/**
 * Sanitizes a redirect URL against open-redirect and XSS injection vectors:
 * rejects protocol-relative URLs (`//...`, `/\...`, `\...`), control characters,
 * and non-http(s)/non-relative schemes (`javascript:`, `data:`, etc.), falling
 * back to `fallback` (default `"/"`).
 */
export function safeRedirectUrl(raw: string | null | undefined, fallback = "/"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  if (CONTROL_CHAR_RE.test(trimmed)) return fallback;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\")) {
    return fallback;
  }
  const hasHttpScheme = HTTP_SCHEME_RE.test(trimmed);
  if (SCHEME_PREFIX_RE.test(trimmed) && !hasHttpScheme) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, "http://uivm.local");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return fallback;
    }
    if (!hasHttpScheme && parsed.host !== "uivm.local") {
      return fallback;
    }
  } catch {
    return fallback;
  }
  return trimmed;
}

function defaultRedirectFromReferer(req: Request): string {
  const referer = req.headers.get("referer");
  if (!referer) return "/";
  try {
    const parsed = new URL(referer);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "/";
    }
    return safeRedirectUrl(`${parsed.pathname}${parsed.search}`, "/");
  } catch {
    return safeRedirectUrl(referer, "/");
  }
}

function prefersJson(req: Request): boolean {
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  if (!accept.includes("application/json")) return false;
  if (accept.includes("text/html")) return false;
  return true;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      out[key] = sanitizeJsonValue(val);
    }
    return out;
  }
  return value;
}

function trimPayloadValues(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (typeof val === "string") {
      out[key] = val.trim();
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) => (typeof item === "string" ? item.trim() : item));
    } else {
      out[key] = val;
    }
  }
  return out;
}

function jsonToFormFields(obj: Record<string, unknown>): FormFields {
  const out: Record<string, string | readonly string[]> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(key) || val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      const list = val.map((item) => String(item));
      out[key] = list.length === 1 ? list[0]! : list;
    } else if (typeof val === "string") {
      out[key] = val;
    } else {
      out[key] = String(val);
    }
  }
  return out;
}

function collectEntries(
  entries: Iterable<readonly [string, FormDataEntryValue | string]>,
): FormFields {
  const buckets = new Map<string, string[]>();
  for (const [key, rawVal] of entries) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const strVal = typeof rawVal === "string" ? rawVal : rawVal.name;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(strVal);
  }
  const fields: Record<string, string | readonly string[]> = {};
  for (const [key, list] of buckets) {
    fields[key] = list.length === 1 ? list[0]! : list;
  }
  return fields;
}

interface ParsedBody {
  readonly fields: FormFields;
  readonly rawPayload: Record<string, unknown>;
}

async function parseRequestBody(req: Request): Promise<ParsedBody> {
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();

  if (contentType.includes("application/json")) {
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      throw new IvmValidationError({ message: "Invalid JSON request body" });
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new IvmValidationError({ message: "JSON request body must be an object" });
    }
    const sanitized = sanitizeJsonValue(raw) as Record<string, unknown>;
    return {
      fields: jsonToFormFields(sanitized),
      rawPayload: sanitized,
    };
  }

  if (contentType.includes("multipart/form-data")) {
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      throw new IvmValidationError({ message: "Invalid multipart/form-data request body" });
    }
    const entries: Array<readonly [string, FormDataEntryValue]> = [];
    formData.forEach((value, key) => {
      entries.push([key, value]);
    });
    const fields = collectEntries(entries);
    return { fields, rawPayload: { ...fields } };
  }

  const text = await req.text();
  const params = new URLSearchParams(text);
  const entries: Array<readonly [string, string]> = [];
  params.forEach((value, key) => {
    entries.push([key, value]);
  });
  const fields = collectEntries(entries);
  return { fields, rawPayload: { ...fields } };
}

function isTableEntry(entry: unknown): entry is Table<any, "server", any> {
  return entry !== null && typeof entry === "object" && "__ivmTable" in entry;
}

function isActionImplEntry(entry: unknown): entry is ActionImpl<any, any> {
  return entry !== null && typeof entry === "object" && "def" in entry && "handler" in entry;
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function serializeError(error: unknown): {
  readonly status: number;
  readonly payload: {
    readonly _tag: string;
    readonly message: string;
    readonly issues?: readonly ValidationIssue[];
  };
} {
  if (isIvmAuthError(error)) {
    return {
      status: 403,
      payload: { _tag: "IvmAuthError", message: error.message },
    };
  }
  if (isIvmConflictError(error)) {
    return {
      status: 409,
      payload: { _tag: "IvmConflictError", message: error.message },
    };
  }
  if (isIvmNotFoundError(error)) {
    return {
      status: 404,
      payload: { _tag: "IvmNotFoundError", message: error.message },
    };
  }
  if (isIvmValidationError(error)) {
    const issues = (error as { issues?: readonly ValidationIssue[] }).issues;
    return {
      status: 400,
      payload: {
        _tag: "IvmValidationError",
        message: error.message,
        ...(issues && issues.length > 0 ? { issues } : {}),
      },
    };
  }
  const tag =
    error !== null &&
    typeof error === "object" &&
    "_tag" in error &&
    typeof (error as { _tag?: unknown })._tag === "string"
      ? (error as { _tag: string })._tag
      : error instanceof Error
        ? error.name || "Error"
        : "Error";
  const message = error instanceof Error ? error.message : String(error);
  return {
    status: 400,
    payload: { _tag: tag, message },
  };
}

/**
 * Creates a Web-standard Request/Response HTTP form handler backed by an
 * `IvmServer`. Supports progressive enhancement (`303 See Other` redirects for
 * standard HTML `<form method="post">` submissions) and JSON content
 * negotiation (`Accept: application/json`).
 */
export function createFormHandler(server: IvmServer, options: FormHandlerOptions): FormHandler {
  const basePath = (options.basePath ?? "/api/uivm/form").replace(/\/+$/, "");
  const prefix = `${basePath}/`;

  const matches = (req: Request): boolean => {
    try {
      const url = new URL(req.url, "http://uivm.local");
      return url.pathname.startsWith(prefix);
    } catch {
      return false;
    }
  };

  const handle = async (req: Request): Promise<Response> => {
    if (req.method.toUpperCase() !== "POST") {
      return jsonResponse(
        { ok: false, error: { _tag: "MethodNotAllowed", message: "Method Not Allowed" } },
        405,
        { allow: "POST" },
      );
    }

    let pathname: string;
    try {
      pathname = new URL(req.url, "http://uivm.local").pathname;
    } catch {
      return jsonResponse(
        { ok: false, error: { _tag: "IvmNotFoundError", message: "Invalid request URL" } },
        404,
      );
    }

    if (!pathname.startsWith(prefix)) {
      return jsonResponse(
        { ok: false, error: { _tag: "IvmNotFoundError", message: "Form endpoint not found" } },
        404,
      );
    }

    const rawName = pathname.slice(prefix.length).replace(/\/+$/, "");
    let formName: string;
    try {
      formName = decodeURIComponent(rawName);
    } catch {
      formName = rawName;
    }

    if (!Object.prototype.hasOwnProperty.call(options.forms, formName)) {
      return jsonResponse(
        { ok: false, error: { _tag: "IvmNotFoundError", message: `Unknown form "${formName}"` } },
        404,
      );
    }

    const rawEntry = options.forms[formName]!;
    const entry: FormHandlerEntry = isTableEntry(rawEntry)
      ? { table: rawEntry }
      : isActionImplEntry(rawEntry)
        ? { action: rawEntry }
        : rawEntry;

    const wantJson = prefersJson(req);
    let fields: FormFields = {};

    try {
      const parsed = await parseRequestBody(req);
      fields = parsed.fields;
      const session = options.getSession ? await options.getSession(req) : undefined;

      let result: unknown;

      if (entry.action) {
        const action = entry.action;
        const def = action.def;
        const payload = entry.parse ? await entry.parse(fields, req) : parsed.rawPayload;
        const validatedInput = await validateActionSchema(def.input, payload, def.name);

        if (action.authorize) {
          const allowed = await action.authorize({ input: validatedInput, session });
          if (!allowed) {
            throw new IvmAuthError({
              message: `Unauthorized action "${def.name}"`,
              table: "@action",
              key: def.name,
            });
          }
        }

        const rawOutput = await action.handler({
          input: validatedInput,
          server,
          session,
        });
        result = def.output
          ? await validateActionSchema(def.output, rawOutput, def.name)
          : rawOutput;
      } else if (entry.table) {
        const table = entry.table;
        const meta = getTableMeta(table);
        const hasCustomParse = typeof entry.parse === "function";
        const shouldTrim = (entry.trim ?? options.trim) !== false;
        const shouldEmptyAsUndefined = hasCustomParse
          ? entry.emptyAsUndefined === true
          : (entry.emptyAsUndefined ?? options.emptyAsUndefined) !== false;

        const rawCandidate = hasCustomParse
          ? await entry.parse!(fields, req)
          : shouldTrim
            ? trimPayloadValues(parsed.rawPayload)
            : parsed.rawPayload;

        if (!rawCandidate || typeof rawCandidate !== "object" || Array.isArray(rawCandidate)) {
          throw new IvmValidationError({
            message: `Form "${formName}" payload must be an object`,
            table: meta.name,
          });
        }

        const candidate = applyTableDefaults(
          table,
          rawCandidate as Record<string, unknown>,
          shouldEmptyAsUndefined ? { emptyAsUndefined: true } : undefined,
        );

        const validation = validateTableRow(table, candidate);
        if (!validation.ok) {
          throw new IvmValidationError({
            message: `Validation failed for table ${meta.name}: ${validation.message}`,
            table: meta.name,
            issues: [...validation.issues],
          });
        }

        const validatedRow = validation.value as Record<string, unknown>;
        let rowKey = "";
        try {
          rowKey = String(meta.getKey(validatedRow));
        } catch {
          rowKey = "";
        }
        if (rowKey === "" || rowKey === "undefined" || rowKey === "null") {
          throw new IvmValidationError({
            message: `Missing or invalid primary key for table ${meta.name}`,
            table: meta.name,
            key: rowKey,
          });
        }

        if (meta.authorize) {
          const allowed = await meta.authorize({
            op: "insert",
            key: rowKey,
            row: validatedRow,
            session,
          });
          if (!allowed) {
            throw new IvmAuthError({
              message: `Unauthorized ${meta.name} mutation for key ${rowKey}`,
              table: meta.name,
              key: rowKey,
            });
          }
        }

        let canonicalRow: Record<string, unknown> = validatedRow;
        const persistence = (server as { readonly __ivmPersistence?: { persist(ops: readonly any[]): any } })
          .__ivmPersistence;
        if (persistence) {
          const persisted = await persistence.persist([
            { table: meta.name, op: "insert", key: rowKey, row: validatedRow },
          ]);
          const returned = persisted?.[`${meta.name}:${rowKey}`];
          if (returned && typeof returned === "object") {
            canonicalRow = { ...validatedRow, ...returned };
          }
        }

        server.insert(table, canonicalRow, { session });
        result = canonicalRow;
      } else {
        throw new IvmValidationError({
          message: `Form "${formName}" must configure a table or action`,
        });
      }

      if (wantJson) {
        return jsonResponse({ ok: true, value: result }, 200);
      }

      const rawRedirect =
        typeof entry.redirectTo === "function"
          ? entry.redirectTo(result, fields, req)
          : entry.redirectTo;
      const location =
        rawRedirect !== undefined
          ? safeRedirectUrl(rawRedirect, "/")
          : defaultRedirectFromReferer(req);

      return new Response(null, {
        status: 303,
        headers: { location },
      });
    } catch (error) {
      if (!wantJson && entry.onError) {
        return await entry.onError(error, fields, req);
      }
      const { status, payload } = serializeError(error);
      return jsonResponse({ ok: false, error: payload }, status);
    }
  };

  return {
    basePath,
    matches,
    handle,
  };
}
