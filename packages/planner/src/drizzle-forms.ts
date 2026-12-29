/**
 * Headless form, filter/URL, grid/TanStack-Table, and resource contracts
 * derived from a configured Drizzle model (`fromDrizzle(...).configure(...)`).
 *
 * Strictly zero runtime dependency on `drizzle-orm`, SQLite drivers, or
 * `@tanstack/react-table`. All state primitives use `@doeixd/uivm-core`'s
 * `createLiveValue` so they work standalone in SSR/Node/tests AND reactively
 * inside `@doeixd/uivm/dom`.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  IvmValidationError,
  createLiveValue,
  isIvmValidationError,
  type LiveValue,
  type ValidationIssue,
} from "@doeixd/uivm-core";
import { defineAction, implementAction } from "./action.js";
import type { FormFields, FormHandlerEntry } from "./form.js";
import type { IvmServer } from "./server.js";
import {
  createBrowserUrlAdapter,
  urlParam,
  type QueryCodecMap,
  type UrlAdapter,
  type UrlParamCodec,
} from "./url.js";
import type {
  ConfiguredDrizzleModel,
  ConfiguredEntityRuntime,
  FieldControlKind,
  FieldValidationResult,
  ModelSchema,
  PublishedFieldMeta,
} from "./drizzle-model.js";

// ---------------------------------------------------------------------------
// Internal reactive signal helper (zero Solid/React dependency)
// ---------------------------------------------------------------------------

interface InternalSignal<T> {
  readonly live: LiveValue<T>;
  get(): T;
  set(next: T): void;
}

function makeSignal<T>(initial: T): InternalSignal<T> {
  let value = initial;
  const listeners = new Set<(val: T) => void>();
  const get = () => value;
  const subscribe = (listener: (val: T) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const live = createLiveValue(get, subscribe);
  return {
    live,
    get,
    set(next: T) {
      if (Object.is(value, next)) return;
      value = next;
      for (const listener of [...listeners]) {
        listener(value);
      }
    },
  };
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const hasOwn = Object.prototype.hasOwnProperty;

function shallowEqualRecord(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!hasOwn.call(b, key) || !Object.is(a[key], b[key])) return false;
  }
  return true;
}

function humanizeFieldName(name: string): string {
  const spaced = name
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return name;
  return spaced[0]!.toUpperCase() + spaced.slice(1);
}

function extractScalarFormValue(
  raw: string | readonly string[] | undefined,
  isBoolean: boolean,
): string | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined;
    // Hidden "false" + checked checkbox "true"/"on" pattern -> last entry wins for booleans
    return isBoolean ? String(raw[raw.length - 1]) : String(raw[0]);
  }
  return String(raw);
}

function parseBooleanValue(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "off" || lower === "no" || lower === "") {
      return false;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 1. Headless Form Contract (`defineModelForm` + `createForm`)
// ---------------------------------------------------------------------------

export interface FormFieldOption<V extends string = string> {
  readonly value: V;
  readonly label: string;
}

export interface ModelFormFieldOverride {
  readonly label?: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control?: FieldControlKind;
  readonly rows?: number;
  readonly step?: number;
  readonly required?: boolean;
  readonly optionLabels?: Readonly<Record<string, string>>;
  readonly defaultValue?: unknown;
  readonly trim?: boolean;
  readonly emptyAsNull?: boolean;
}

export type ModelFormFieldsSpec<K extends string = string> =
  | readonly K[]
  | { readonly [P in K]?: true | ModelFormFieldOverride };

export type FormFieldKeysOfSpec<TSpec> = TSpec extends readonly (infer K extends string)[]
  ? K
  : TSpec extends Record<string, any>
    ? {
        [K in keyof TSpec & string]: TSpec[K] extends undefined | false ? never : K;
      }[keyof TSpec & string]
    : never;

export interface ModelFormConfig<
  TAllowedField extends string = string,
  TFields extends ModelFormFieldsSpec<TAllowedField> = ModelFormFieldsSpec<TAllowedField>,
  TContext extends readonly string[] = readonly [],
  TMode extends "create" | "edit" = "create" | "edit",
> {
  readonly name: string;
  readonly mode: TMode;
  readonly fields: TFields;
  readonly context?: TContext;
  readonly reset?: Partial<Record<string, unknown>>;
  readonly actionUrl?: string;
}

export interface ResolvedFormFieldMeta<V = unknown> {
  readonly name: string;
  readonly columnName: string;
  readonly kind: PublishedFieldMeta["kind"];
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control: FieldControlKind;
  readonly rows?: number;
  readonly step?: number;
  readonly required: boolean;
  readonly nullable: boolean;
  readonly trim: boolean;
  readonly emptyAsNull: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: V;
  readonly enumValues?: readonly string[];
  readonly options: readonly FormFieldOption[];
  readonly constraints: PublishedFieldMeta["constraints"];
}

export interface ModelFormHandlerOptions<
  TInput extends Record<string, any>,
  TContext extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> {
  readonly resolveContext?: (ctx: {
    readonly context: Readonly<Record<string, string | undefined>>;
    readonly req: Request;
    readonly server: IvmServer;
    readonly session: unknown;
  }) => TContext | Promise<TContext>;
  readonly authorize?: (ctx: {
    readonly input: TInput;
    readonly context: TContext;
    readonly req: Request;
    readonly server: IvmServer;
    readonly session: unknown;
  }) => boolean | Promise<boolean>;
  readonly submit: (ctx: {
    readonly input: TInput;
    readonly context: TContext;
    readonly req: Request;
    readonly server: IvmServer;
    readonly session: unknown;
  }) => TResult | Promise<TResult>;
  readonly redirectTo?: string | ((result: TResult, fields: FormFields, req: Request) => string);
  readonly onError?: (error: unknown, fields: FormFields, req: Request) => Response | Promise<Response>;
}

export interface ModelFormDef<
  TRow extends object = Record<string, any>,
  TFieldKey extends keyof TRow & string = keyof TRow & string,
  TContextKey extends string = string,
  TMode extends "create" | "edit" = "create" | "edit",
> {
  readonly __uivmModelForm: true;
  readonly entity: string;
  readonly name: string;
  readonly mode: TMode;
  readonly actionUrl: string;
  readonly fieldNames: readonly TFieldKey[];
  readonly context: readonly TContextKey[];
  readonly fields: { readonly [K in TFieldKey]: ResolvedFormFieldMeta<TRow[K]> };
  readonly initialValues: { readonly [K in TFieldKey]: TRow[K] };
  readonly resetValues?: Partial<{ readonly [K in TFieldKey]: TRow[K] }>;
  readonly schema: ModelSchema<
    TMode extends "edit" ? Partial<Pick<TRow, TFieldKey>> : Pick<TRow, TFieldKey>,
    Record<string, unknown>
  >;
  /**
   * Pure allowlisted decoder for raw form/JSON payloads:
   * strips undisclosed/private fields, handles absent checkboxes, trims strings,
   * respects blank-vs-null, and applies literal defaults once on create.
   */
  decode(
    raw: Readonly<Record<string, unknown>>,
    options?: { readonly nativeForm?: boolean },
  ): TMode extends "edit" ? Partial<Pick<TRow, TFieldKey>> : Pick<TRow, TFieldKey>;
  /** Validates a decoded or raw payload against the exact form schema and field rules. */
  validate(
    raw: Readonly<Record<string, unknown>>,
    options?: { readonly nativeForm?: boolean },
  ): FieldValidationResult<
    TMode extends "edit" ? Partial<Pick<TRow, TFieldKey>> : Pick<TRow, TFieldKey>
  >;
  /**
   * Compiles this static form definition into a `FormHandlerEntry` consumable
   * directly by `createFormHandler(server, { forms: { [name]: formDef.handler(...) } })`.
   */
  handler<TContext extends Record<string, unknown> = Record<TContextKey, string | undefined>, TResult = unknown>(
    options: ModelFormHandlerOptions<
      TMode extends "edit" ? Partial<Pick<TRow, TFieldKey>> : Pick<TRow, TFieldKey>,
      TContext,
      TResult
    >,
  ): FormHandlerEntry;
  readonly __draft?: { [K in TFieldKey]: TRow[K] };
  readonly __input?: TMode extends "edit" ? Partial<Pick<TRow, TFieldKey>> : Pick<TRow, TFieldKey>;
  readonly __errors?: Partial<Record<TFieldKey | "_form", string>>;
}

export type DraftOf<F> = F extends ModelFormDef<infer TRow, infer TFieldKey, any, any>
  ? { [K in TFieldKey]: TRow[K] }
  : never;

export type InputOf<F> = F extends ModelFormDef<infer TRow, infer TFieldKey, any, infer TMode>
  ? TMode extends "edit"
    ? Partial<Pick<TRow, TFieldKey>>
    : Pick<TRow, TFieldKey>
  : never;

export type ErrorsOf<F> = F extends ModelFormDef<any, infer TFieldKey, any, any>
  ? Partial<Record<TFieldKey | "_form", string>>
  : never;

function normalizeFieldSpecEntries<K extends string>(
  spec: ModelFormFieldsSpec<K>,
): Array<[K, ModelFormFieldOverride]> {
  if (Array.isArray(spec)) {
    return (spec as readonly K[]).map((name) => [name, {}]);
  }
  const out: Array<[K, ModelFormFieldOverride]> = [];
  for (const [name, value] of Object.entries(spec as Record<string, true | ModelFormFieldOverride | undefined>)) {
    if (!value) continue;
    out.push([name as K, value === true ? {} : value]);
  }
  return out;
}

function buildOptionsFromEnum(
  enumValues: readonly string[] | undefined,
  optionLabels: Readonly<Record<string, string>> | undefined,
): readonly FormFieldOption[] {
  if (!enumValues || enumValues.length === 0) return [];
  return Object.freeze(
    enumValues.map((value) =>
      Object.freeze({
        value,
        label: optionLabels?.[value] ?? humanizeFieldName(value),
      }),
    ),
  );
}

function computeInitialDraftValue(field: ResolvedFormFieldMeta<any>): unknown {
  if (field.defaultValue !== undefined) return field.defaultValue;
  if (field.nullable) return null;
  switch (field.kind) {
    case "boolean":
      return false;
    case "number":
      return 0;
    case "enum":
      return field.enumValues?.[0] ?? "";
    case "string":
    case "date":
    default:
      return "";
  }
}

function getEntityRuntime(
  model: ConfiguredDrizzleModel<any, any>,
  entity: string,
  caller: string,
): ConfiguredEntityRuntime {
  const rt = model.__internal?.entities.get(entity);
  if (!rt) {
    throw new TypeError(`${caller}: unknown entity "${entity}"`);
  }
  return rt;
}

export function defineModelForm<
  TRow extends object,
  TAllowedField extends keyof TRow & string,
  const TFields extends ModelFormFieldsSpec<TAllowedField>,
  const TContext extends readonly (keyof TRow & string)[] = readonly [],
  const TMode extends "create" | "edit" = "create" | "edit",
>(
  model: ConfiguredDrizzleModel<any, any>,
  entity: string,
  config: ModelFormConfig<TAllowedField, TFields, TContext, TMode>,
): ModelFormDef<TRow, Extract<FormFieldKeysOfSpec<TFields>, keyof TRow & string>, TContext[number], TMode> {
  const rt = getEntityRuntime(model, entity, "defineModelForm");
  if (!config.name || typeof config.name !== "string") {
    throw new TypeError(`defineModelForm(${entity}): form "name" must be a non-empty string`);
  }

  const allowedSet = config.mode === "create" ? rt.publishSets.create : rt.publishSets.patch;
  const entries = normalizeFieldSpecEntries(config.fields);
  if (entries.length === 0) {
    throw new TypeError(`defineModelForm(${entity}, "${config.name}"): at least one field is required`);
  }

  const contextKeys: string[] = [];
  for (const ctxKey of config.context ?? []) {
    if (!rt.normalized.columnsByKey.has(ctxKey)) {
      throw new TypeError(
        `defineModelForm(${entity}, "${config.name}"): unknown context field "${ctxKey}" on entity "${entity}"`,
      );
    }
    contextKeys.push(ctxKey);
  }

  const fieldNames: string[] = [];
  const fieldsMap: Record<string, ResolvedFormFieldMeta<any>> = {};
  const initialValues: Record<string, unknown> = {};

  for (const [fieldName, override] of entries) {
    if (!allowedSet.has(fieldName)) {
      const capability = config.mode === "create" ? "publish.create" : "publish.patch";
      throw new Error(
        `defineModelForm(${entity}, "${config.name}"): field "${fieldName}" is not allowed in ${capability} for mode "${config.mode}". ` +
          `Private or non-writable columns cannot be exposed in forms.`,
      );
    }
    const pubField = rt.publishedFields[fieldName];
    const normCol = rt.normalized.columnsByKey.get(fieldName);
    if (!pubField || !normCol) {
      throw new Error(
        `defineModelForm(${entity}, "${config.name}"): field "${fieldName}" metadata is missing`,
      );
    }
    if (normCol.readOnly || normCol.generated) {
      throw new Error(
        `defineModelForm(${entity}, "${config.name}"): field "${fieldName}" is generated/read-only and cannot be edited`,
      );
    }

    const optionLabels = {
      ...(pubField.presentation.optionLabels ?? {}),
      ...(override.optionLabels ?? {}),
    };
    const options = buildOptionsFromEnum(pubField.enumValues, optionLabels);
    const hasLiteralDefault =
      override.defaultValue !== undefined || pubField.defaultProvenance === "literal";
    const resolvedDefault =
      override.defaultValue !== undefined
        ? override.defaultValue
        : pubField.defaultProvenance === "literal"
          ? pubField.defaultValue
          : undefined;
    const trim = override.trim ?? pubField.constraints.trim ?? false;
    const emptyAsNull = override.emptyAsNull ?? pubField.nullable;
    const required =
      override.required ??
      (config.mode === "create" ? !pubField.nullable && !pubField.hasDefault && !hasLiteralDefault : false);

    const resolved: ResolvedFormFieldMeta<any> = Object.freeze({
      name: fieldName,
      columnName: pubField.columnName,
      kind: pubField.kind,
      label: override.label ?? pubField.presentation.label ?? humanizeFieldName(fieldName),
      ...(override.description !== undefined || pubField.presentation.description !== undefined
        ? { description: override.description ?? pubField.presentation.description }
        : {}),
      ...(override.placeholder !== undefined || pubField.presentation.placeholder !== undefined
        ? { placeholder: override.placeholder ?? pubField.presentation.placeholder }
        : {}),
      control: override.control ?? pubField.presentation.control,
      ...(override.rows !== undefined || pubField.presentation.rows !== undefined
        ? { rows: override.rows ?? pubField.presentation.rows }
        : {}),
      ...(override.step !== undefined || pubField.presentation.step !== undefined
        ? { step: override.step ?? pubField.presentation.step }
        : {}),
      required,
      nullable: pubField.nullable,
      trim,
      emptyAsNull,
      hasDefault: pubField.hasDefault || hasLiteralDefault,
      ...(resolvedDefault !== undefined ? { defaultValue: resolvedDefault } : {}),
      ...(pubField.enumValues ? { enumValues: pubField.enumValues } : {}),
      options,
      constraints: pubField.constraints,
    });

    fieldNames.push(fieldName);
    fieldsMap[fieldName] = resolved;
    initialValues[fieldName] = computeInitialDraftValue(resolved);
  }

  const fieldSet = new Set(fieldNames);
  const actionUrl = config.actionUrl ?? `/api/uivm/form/${encodeURIComponent(config.name)}`;

  const decode = (
    raw: Readonly<Record<string, unknown>>,
    options?: { readonly nativeForm?: boolean },
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    const isNative = options?.nativeForm === true;
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

    for (const name of fieldNames) {
      const meta = fieldsMap[name]!;
      const present = hasOwn.call(input, name) && input[name] !== undefined;

      if (!present) {
        if (meta.kind === "boolean" && isNative) {
          // Rendered HTML checkbox omitted from native POST -> false
          out[name] = false;
        } else if (config.mode === "create" && meta.defaultValue !== undefined) {
          out[name] = meta.defaultValue;
        }
        continue;
      }

      let val: unknown = input[name];
      if (isNative && (typeof val === "string" || Array.isArray(val))) {
        val = extractScalarFormValue(val as string | readonly string[], meta.kind === "boolean");
      }

      if (meta.kind === "boolean") {
        const parsedBool = parseBooleanValue(val);
        out[name] = parsedBool !== undefined ? parsedBool : val;
        continue;
      }

      if (meta.kind === "number") {
        if (typeof val === "string") {
          const trimmed = val.trim();
          if (trimmed === "") {
            if (meta.emptyAsNull && meta.nullable) {
              out[name] = null;
            } else if (config.mode === "create" && meta.defaultValue !== undefined) {
              out[name] = meta.defaultValue;
            } else {
              out[name] = Number.NaN;
            }
          } else {
            out[name] = Number(trimmed);
          }
        } else {
          out[name] = val;
        }
        continue;
      }

      if (typeof val === "string") {
        const normalizedStr = meta.trim ? val.trim() : val;
        if (normalizedStr === "") {
          if (config.mode === "create" && meta.defaultValue !== undefined && meta.kind === "enum") {
            out[name] = meta.defaultValue;
          } else if (meta.emptyAsNull && meta.nullable) {
            out[name] = null;
          } else if (
            config.mode === "create" &&
            meta.defaultValue !== undefined &&
            meta.defaultValue !== "" &&
            !meta.required
          ) {
            out[name] = meta.defaultValue;
          } else {
            out[name] = normalizedStr;
          }
        } else {
          out[name] = normalizedStr;
        }
        continue;
      }

      out[name] = val;
    }

    return out;
  };

  const validate = (
    raw: Readonly<Record<string, unknown>>,
    options?: { readonly nativeForm?: boolean },
  ): FieldValidationResult<any> => {
    const decoded = decode(raw, options);
    const issues: ValidationIssue[] = [];

    for (const name of fieldNames) {
      const meta = fieldsMap[name]!;
      const present = hasOwn.call(decoded, name);
      const val = decoded[name];

      if (!present || val === undefined) {
        if (config.mode === "create" && !meta.nullable && !meta.hasDefault) {
          issues.push({ path: name, message: `${meta.label} is required.` });
        }
        continue;
      }

      if (val === null) {
        if (!meta.nullable) {
          issues.push({ path: name, message: `${meta.label} cannot be null.` });
        }
        continue;
      }

      const fieldIssues = rt.validateFieldValue(name, val);
      for (const issue of fieldIssues) {
        issues.push(issue);
      }
    }

    if (issues.length > 0) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of issues) {
        const key = issue.path && issue.path.length > 0 ? issue.path : "_form";
        if (!(key in fieldErrors)) fieldErrors[key] = issue.message;
      }
      return {
        ok: false,
        issues,
        fieldErrors,
        message: issues.map((i) => i.message).join("; "),
      };
    }

    return {
      ok: true,
      value: decoded,
      issues: [],
      fieldErrors: {},
    };
  };

  const standardSchema: StandardSchemaV1<Record<string, unknown>, any> = {
    "~standard": {
      version: 1,
      vendor: "uivm-drizzle-form",
      validate(value: unknown) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          return { issues: [{ message: `Form "${config.name}" payload must be an object.` }] };
        }
        const rec = value as Record<string, unknown>;
        const extraIssues: StandardSchemaV1.Issue[] = [];
        for (const k of Object.keys(rec)) {
          if (FORBIDDEN_KEYS.has(k) || !fieldSet.has(k)) {
            extraIssues.push({
              path: [k],
              message: `Unexpected or unpublished field "${k}" for form "${config.name}".`,
            });
          }
        }
        if (extraIssues.length > 0) return { issues: extraIssues };
        const res = validate(rec);
        if (!res.ok) {
          return {
            issues: res.issues.map((issue) =>
              issue.path ? { path: [issue.path], message: issue.message } : { message: issue.message },
            ),
          };
        }
        return { value: res.value };
      },
    },
  };

  const formSchema: ModelSchema<any, Record<string, unknown>> = {
    ...standardSchema,
    fields: Object.freeze([...fieldNames]),
    validate(value: unknown) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        const issues: ValidationIssue[] = [
          { message: `Form "${config.name}" payload must be an object.` },
        ];
        return { ok: false, issues, fieldErrors: { _form: issues[0]!.message }, message: issues[0]!.message };
      }
      const rec = value as Record<string, unknown>;
      const unexpected: ValidationIssue[] = [];
      for (const k of Object.keys(rec)) {
        if (FORBIDDEN_KEYS.has(k) || !fieldSet.has(k)) {
          unexpected.push({
            path: k,
            message: `Unexpected or unpublished field "${k}" for form "${config.name}".`,
          });
        }
      }
      if (unexpected.length > 0) {
        const fieldErrors: Record<string, string> = {};
        for (const issue of unexpected) {
          if (issue.path && !(issue.path in fieldErrors)) fieldErrors[issue.path] = issue.message;
        }
        return {
          ok: false,
          issues: unexpected,
          fieldErrors,
          message: unexpected.map((i) => i.message).join("; "),
        };
      }
      return validate(rec);
    },
  };

  const formDef: ModelFormDef<any, any, any, any> = {
    __uivmModelForm: true,
    entity,
    name: config.name,
    mode: config.mode,
    actionUrl,
    fieldNames: Object.freeze([...fieldNames]),
    context: Object.freeze([...contextKeys]),
    fields: Object.freeze(fieldsMap),
    initialValues: Object.freeze(initialValues),
    ...(config.reset ? { resetValues: Object.freeze({ ...config.reset }) } : {}),
    schema: formSchema,
    decode: decode as any,
    validate: validate as any,
    handler<TContext extends Record<string, unknown>, TResult>(
      handlerOptions: ModelFormHandlerOptions<any, TContext, TResult>,
    ): FormHandlerEntry {
      interface ParsedFormEnvelope {
        readonly rawFields: FormFields;
        readonly rawContext: Record<string, string | undefined>;
        readonly req: Request;
      }

      const actionDef = defineAction<ParsedFormEnvelope, TResult>({
        name: `form:${config.name}`,
      });

      const actionImpl = implementAction(actionDef, {
        async handler({ input: envelope, server, session }) {
          const validation = validate(envelope.rawFields, { nativeForm: true });
          if (!validation.ok) {
            throw new IvmValidationError({
              message: `Validation failed for form "${config.name}": ${validation.message}`,
              table: entity,
              issues: [...validation.issues],
            });
          }

          const resolvedContext = (
            handlerOptions.resolveContext
              ? await handlerOptions.resolveContext({
                  context: envelope.rawContext,
                  req: envelope.req,
                  server,
                  session,
                })
              : envelope.rawContext
          ) as TContext;

          if (handlerOptions.authorize) {
            const allowed = await handlerOptions.authorize({
              input: validation.value,
              context: resolvedContext,
              req: envelope.req,
              server,
              session,
            });
            if (!allowed) {
              throw new IvmValidationError({
                message: `Unauthorized form submission "${config.name}"`,
                table: entity,
              });
            }
          }

          return handlerOptions.submit({
            input: validation.value,
            context: resolvedContext,
            req: envelope.req,
            server,
            session,
          });
        },
      });

      return {
        action: actionImpl,
        parse(rawFields, req): ParsedFormEnvelope {
          // Strict allowlist: extract ONLY declared form fields & declared context keys.
          // Undisclosed/private DB columns are never read, forwarded, or echoed.
          const safeFields: Record<string, string | readonly string[]> = {};
          for (const key of fieldNames) {
            if (hasOwn.call(rawFields, key) && rawFields[key] !== undefined) {
              safeFields[key] = rawFields[key]!;
            }
          }
          const rawContext: Record<string, string | undefined> = {};
          for (const ctxKey of contextKeys) {
            const rawVal = hasOwn.call(rawFields, ctxKey) ? rawFields[ctxKey] : undefined;
            rawContext[ctxKey] = extractScalarFormValue(rawVal, false);
          }
          return { rawFields: safeFields, rawContext, req };
        },
        ...(handlerOptions.redirectTo !== undefined
          ? { redirectTo: handlerOptions.redirectTo as FormHandlerEntry["redirectTo"] }
          : {}),
        ...(handlerOptions.onError !== undefined ? { onError: handlerOptions.onError } : {}),
      };
    },
  };

  return Object.freeze(formDef) as any;
}

// ---------------------------------------------------------------------------
// Runtime Headless Form Instance (`createForm`)
// ---------------------------------------------------------------------------

export interface DraftStoreLike<T extends Record<string, any>> {
  get(): Readonly<T>;
  set(partial: Partial<T>): void;
  subscribe?(listener: (value: Readonly<T>) => void): () => void;
}

export interface FormSubmitContext<TDef extends ModelFormDef<any, any, any, any>> {
  readonly input: InputOf<TDef>;
  readonly context: Record<string, unknown>;
  readonly revision: number;
}

export type FormSubmitResult<TDef extends ModelFormDef<any, any, any, any>, TResult = unknown> =
  | {
      readonly ok: true;
      readonly value: TResult;
      readonly input: InputOf<TDef>;
      readonly context: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly skipped?: boolean;
      readonly reason?: "pending" | "validation" | "error";
      readonly error?: unknown;
      readonly issues?: readonly ValidationIssue[];
      readonly fieldErrors?: ErrorsOf<TDef>;
    };

export interface CreateFormOptions<
  TDef extends ModelFormDef<any, any, any, any>,
  TResult = unknown,
> {
  /** Optional explicit instance prefix for DOM IDs (auto-generated uniquely when omitted). */
  readonly id?: string;
  readonly context?: Readonly<Record<string, unknown | (() => unknown)>>;
  readonly initial?: Partial<DraftOf<TDef>>;
  readonly draft?: DraftStoreLike<DraftOf<TDef>>;
  readonly submit?: (ctx: FormSubmitContext<TDef>) => TResult | Promise<TResult>;
  readonly onSuccess?: (result: TResult) => void;
  readonly onError?: (error: unknown) => void;
}

export interface FormFieldHandle<V = unknown> {
  readonly id: string;
  readonly errorId: string;
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly control: FieldControlKind;
  readonly rows?: number;
  readonly step?: number;
  readonly required: boolean;
  readonly nullable: boolean;
  readonly options: readonly FormFieldOption[];
  readonly value: LiveValue<V>;
  readonly error: LiveValue<string | undefined>;
  readonly touched: LiveValue<boolean>;
  readonly dirty: LiveValue<boolean>;
  set(nextValue: V): void;
  blur(): void;
  attrs(): Record<string, unknown>;
}

export interface HiddenContextInput {
  readonly type: "hidden";
  readonly name: string;
  readonly value: string;
}

export interface HeadlessForm<
  TDef extends ModelFormDef<any, any, any, any>,
  TResult = unknown,
> {
  readonly id: string;
  readonly def: TDef;
  readonly fields: {
    readonly [K in keyof DraftOf<TDef> & string]: FormFieldHandle<DraftOf<TDef>[K]>;
  };
  readonly pending: LiveValue<boolean>;
  readonly error: LiveValue<string | undefined>;
  readonly errors: LiveValue<ErrorsOf<TDef>>;
  readonly dirty: LiveValue<boolean>;
  revision(): number;
  values(): DraftOf<TDef>;
  contextValues(): Record<string, unknown>;
  contextInputs(): readonly HiddenContextInput[];
  attrs(): {
    readonly id: string;
    readonly method: "post";
    readonly action: string;
    readonly noValidate: true;
    readonly onSubmit: (event?: any) => Promise<FormSubmitResult<TDef, TResult>>;
  };
  validate(): FieldValidationResult<InputOf<TDef>>;
  submit(
    overrideSubmit?: (ctx: FormSubmitContext<TDef>) => TResult | Promise<TResult>,
  ): Promise<FormSubmitResult<TDef, TResult>>;
  reset(overrides?: Partial<DraftOf<TDef>>): void;
  dispose(): void;
}

let formInstanceCounter = 0;

function extractErrorDetails(error: unknown): {
  readonly message: string;
  readonly issues: readonly ValidationIssue[];
  readonly fieldErrors: Record<string, string>;
} {
  const issues: ValidationIssue[] = [];
  if (isIvmValidationError(error) && Array.isArray((error as { issues?: unknown }).issues)) {
    for (const issue of (error as { issues: readonly ValidationIssue[] }).issues) {
      issues.push(issue);
    }
  } else if (
    error &&
    typeof error === "object" &&
    "issues" in error &&
    Array.isArray((error as { issues?: unknown }).issues)
  ) {
    for (const issue of (error as { issues: readonly ValidationIssue[] }).issues) {
      issues.push(issue);
    }
  }
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path && issue.path.length > 0 ? issue.path : "_form";
    if (!(key in fieldErrors)) fieldErrors[key] = issue.message;
  }
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
  return { message, issues, fieldErrors };
}

/**
 * Instantiates a reactive headless form controller from a static `ModelFormDef`.
 * Generates unique instance-scoped IDs (`${instanceId}-${fieldName}`) so multiple
 * copies on a single SSR page never collide, tracks draft revision and target
 * context across async submissions so delayed completions never clobber newer
 * drafts or switched contexts, and guards against duplicate submissions.
 */
export function createForm<
  TDef extends ModelFormDef<any, any, any, any>,
  TResult = unknown,
>(
  def: TDef,
  options: CreateFormOptions<TDef, TResult> = {},
): HeadlessForm<TDef, TResult> {
  const instanceId = options.id ?? `uivm-form-${def.name}-${++formInstanceCounter}`;

  const computeBaseline = (): Record<string, unknown> => {
    const base: Record<string, unknown> = { ...(def.initialValues as Record<string, unknown>) };
    if (options.draft) {
      const fromDraft = options.draft.get() as Record<string, unknown>;
      for (const name of def.fieldNames) {
        if (hasOwn.call(fromDraft, name) && fromDraft[name] !== undefined) {
          base[name] = fromDraft[name];
        }
      }
    }
    if (options.initial) {
      const init = options.initial as Record<string, unknown>;
      for (const name of def.fieldNames) {
        if (hasOwn.call(init, name) && init[name] !== undefined) {
          base[name] = init[name];
        }
      }
    }
    return base;
  };

  let baseline = computeBaseline();
  let draftRevision = 0;

  const fieldValueSignals = new Map<string, InternalSignal<unknown>>();
  const fieldErrorSignals = new Map<string, InternalSignal<string | undefined>>();
  const fieldTouchedSignals = new Map<string, InternalSignal<boolean>>();
  const fieldDirtySignals = new Map<string, InternalSignal<boolean>>();

  const pendingSig = makeSignal(false);
  const errorSig = makeSignal<string | undefined>(undefined);
  const errorsSig = makeSignal<Record<string, string>>({});
  const dirtySig = makeSignal(false);

  const recomputeFormDirty = () => {
    let anyDirty = false;
    for (const name of def.fieldNames) {
      const isFieldDirty = !Object.is(fieldValueSignals.get(name)!.get(), baseline[name]);
      fieldDirtySignals.get(name)!.set(isFieldDirty);
      if (isFieldDirty) anyDirty = true;
    }
    dirtySig.set(anyDirty);
  };

  const applyFieldErrors = (
    fieldErrorMap: Readonly<Record<string, string>>,
    formMessage: string | undefined,
  ) => {
    const clean: Record<string, string> = {};
    for (const name of def.fieldNames) {
      const msg = fieldErrorMap[name];
      fieldErrorSignals.get(name)!.set(msg);
      if (msg !== undefined) clean[name] = msg;
    }
    if (fieldErrorMap._form) {
      clean._form = fieldErrorMap._form;
    }
    errorsSig.set(Object.freeze(clean));
    errorSig.set(formMessage);
  };

  const clearErrors = () => {
    applyFieldErrors({}, undefined);
  };

  for (const name of def.fieldNames) {
    fieldValueSignals.set(name, makeSignal(baseline[name]));
    fieldErrorSignals.set(name, makeSignal<string | undefined>(undefined));
    fieldTouchedSignals.set(name, makeSignal(false));
    fieldDirtySignals.set(name, makeSignal(false));
  }

  let syncingFromDraft = false;
  const unsubDraft = options.draft?.subscribe?.((nextDraft) => {
    if (syncingFromDraft) return;
    const rec = nextDraft as Record<string, unknown>;
    let changed = false;
    for (const name of def.fieldNames) {
      if (hasOwn.call(rec, name) && !Object.is(fieldValueSignals.get(name)!.get(), rec[name])) {
        fieldValueSignals.get(name)!.set(rec[name]);
        changed = true;
      }
    }
    if (changed) {
      draftRevision++;
      recomputeFormDirty();
    }
  });

  const setFieldValue = (name: string, nextValue: unknown, markTouched = true) => {
    const sig = fieldValueSignals.get(name)!;
    const changed = !Object.is(sig.get(), nextValue);
    sig.set(nextValue);
    if (markTouched) {
      fieldTouchedSignals.get(name)!.set(true);
    }
    if (changed) {
      draftRevision++;
      if (options.draft) {
        syncingFromDraft = true;
        try {
          options.draft.set({ [name]: nextValue } as Partial<DraftOf<TDef>>);
        } finally {
          syncingFromDraft = false;
        }
      }
      if (fieldErrorSignals.get(name)!.get() !== undefined) {
        fieldErrorSignals.get(name)!.set(undefined);
        const prevErrors = { ...errorsSig.get() };
        delete prevErrors[name];
        errorsSig.set(Object.freeze(prevErrors));
        if (Object.keys(prevErrors).length === 0) {
          errorSig.set(undefined);
        }
      }
      recomputeFormDirty();
    }
  };

  const values = (): DraftOf<TDef> => {
    const out: Record<string, unknown> = {};
    for (const name of def.fieldNames) {
      out[name] = fieldValueSignals.get(name)!.get();
    }
    return out as DraftOf<TDef>;
  };

  const contextValues = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const ctxKey of def.context) {
      const provider = options.context?.[ctxKey];
      out[ctxKey] = typeof provider === "function" ? (provider as () => unknown)() : provider;
    }
    return out;
  };

  const contextInputs = (): readonly HiddenContextInput[] => {
    const ctx = contextValues();
    const out: HiddenContextInput[] = [];
    for (const ctxKey of def.context) {
      const val = ctx[ctxKey];
      if (val !== undefined && val !== null) {
        out.push(Object.freeze({ type: "hidden", name: ctxKey, value: String(val) }));
      }
    }
    return Object.freeze(out);
  };

  const fieldsRecord: Record<string, FormFieldHandle<any>> = {};
  for (const name of def.fieldNames) {
    const meta = (def.fields as Record<string, ResolvedFormFieldMeta<any>>)[name]!;
    const fieldId = `${instanceId}-${name}`;
    const errorId = `${instanceId}-${name}-error`;
    const valSig = fieldValueSignals.get(name)!;
    const errSig = fieldErrorSignals.get(name)!;
    const touchedSig = fieldTouchedSignals.get(name)!;
    const fDirtySig = fieldDirtySignals.get(name)!;

    fieldsRecord[name] = Object.freeze({
      id: fieldId,
      errorId,
      name,
      label: meta.label,
      ...(meta.description !== undefined ? { description: meta.description } : {}),
      ...(meta.placeholder !== undefined ? { placeholder: meta.placeholder } : {}),
      control: meta.control,
      ...(meta.rows !== undefined ? { rows: meta.rows } : {}),
      ...(meta.step !== undefined ? { step: meta.step } : {}),
      required: meta.required,
      nullable: meta.nullable,
      options: meta.options,
      value: valSig.live,
      error: errSig.live,
      touched: touchedSig.live,
      dirty: fDirtySig.live,
      set(nextValue: unknown) {
        setFieldValue(name, nextValue, true);
      },
      blur() {
        touchedSig.set(true);
      },
      attrs() {
        const curVal = valSig.get();
        const curErr = errSig.get();
        const isCheckbox = meta.control === "checkbox";
        const baseAttrs: Record<string, unknown> = {
          id: fieldId,
          name,
          required: meta.required,
          "aria-invalid": curErr ? "true" : "false",
          ...(curErr ? { "aria-describedby": errorId } : {}),
          ...(meta.placeholder !== undefined ? { placeholder: meta.placeholder } : {}),
          ...(meta.rows !== undefined ? { rows: meta.rows } : {}),
          ...(meta.step !== undefined ? { step: meta.step } : {}),
          ...(meta.constraints.minLength !== undefined ? { minLength: meta.constraints.minLength } : {}),
          ...(meta.constraints.maxLength !== undefined ? { maxLength: meta.constraints.maxLength } : {}),
          ...(meta.constraints.min !== undefined ? { min: meta.constraints.min } : {}),
          ...(meta.constraints.max !== undefined ? { max: meta.constraints.max } : {}),
          ...(meta.constraints.pattern !== undefined
            ? {
                pattern:
                  meta.constraints.pattern instanceof RegExp
                    ? meta.constraints.pattern.source
                    : meta.constraints.pattern,
              }
            : {}),
          onBlur: () => touchedSig.set(true),
        };
        if (isCheckbox) {
          baseAttrs.type = "checkbox";
          baseAttrs.checked = Boolean(curVal);
          baseAttrs.onChange = (e: any) => {
            const target = e?.currentTarget ?? e?.target;
            setFieldValue(name, Boolean(target?.checked), true);
          };
        } else {
          if (meta.control === "number") baseAttrs.type = "number";
          else if (meta.control === "date") baseAttrs.type = "date";
          else if (meta.control === "text") baseAttrs.type = "text";
          baseAttrs.value = curVal === null || curVal === undefined ? "" : String(curVal);
          const handler = (e: any) => {
            const target = e?.currentTarget ?? e?.target;
            const rawStr = target?.value;
            if (meta.kind === "number") {
              setFieldValue(name, rawStr === "" ? (meta.nullable ? null : "") : Number(rawStr), true);
            } else {
              setFieldValue(name, rawStr, true);
            }
          };
          if (meta.control === "select") {
            baseAttrs.onChange = handler;
          } else {
            baseAttrs.onInput = handler;
            baseAttrs.onChange = handler;
          }
        }
        return baseAttrs;
      },
    });
  }

  const reset = (overrides?: Partial<DraftOf<TDef>>) => {
    const nextPatch: Record<string, unknown> = {};
    const ov = (overrides ?? {}) as Record<string, unknown>;
    const resetTemplate = def.resetValues as Record<string, unknown> | undefined;

    for (const name of def.fieldNames) {
      let nextVal: unknown;
      if (hasOwn.call(ov, name)) {
        nextVal = ov[name];
      } else if (resetTemplate && hasOwn.call(resetTemplate, name)) {
        nextVal = resetTemplate[name];
      } else if (resetTemplate) {
        // Partial reset (e.g. `{ title: "" }` keeps chosen priority!)
        nextVal = fieldValueSignals.get(name)!.get();
      } else {
        nextVal = baseline[name];
      }
      fieldValueSignals.get(name)!.set(nextVal);
      fieldTouchedSignals.get(name)!.set(false);
      nextPatch[name] = nextVal;
    }

    if (def.mode === "edit" && overrides) {
      baseline = { ...baseline, ...nextPatch };
    }
    draftRevision++;
    if (options.draft) {
      syncingFromDraft = true;
      try {
        options.draft.set(nextPatch as Partial<DraftOf<TDef>>);
      } finally {
        syncingFromDraft = false;
      }
    }
    clearErrors();
    recomputeFormDirty();
  };

  const validateCurrent = (): FieldValidationResult<InputOf<TDef>> => {
    const result = def.validate(values());
    if (!result.ok) {
      applyFieldErrors(result.fieldErrors, result.message);
    } else {
      clearErrors();
    }
    return result as FieldValidationResult<InputOf<TDef>>;
  };

  const captureAutofillFromEvent = (event: any) => {
    const formEl = event?.currentTarget ?? event?.target;
    const elements = formEl?.elements as ArrayLike<any> | undefined;
    if (!elements) return;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const name = el?.name;
      if (!name || !fieldValueSignals.has(name)) continue;
      const meta = (def.fields as Record<string, ResolvedFormFieldMeta<any>>)[name]!;
      if (el.type === "checkbox") {
        const checked = Boolean(el.checked);
        if (!Object.is(fieldValueSignals.get(name)!.get(), checked)) {
          setFieldValue(name, checked, false);
        }
      } else if (el.type !== "radio" && typeof el.value === "string") {
        const cur = fieldValueSignals.get(name)!.get();
        const nextVal = meta.kind === "number" ? (el.value === "" ? (meta.nullable ? null : "") : Number(el.value)) : el.value;
        if (!Object.is(cur, nextVal)) {
          setFieldValue(name, nextVal, false);
        }
      }
    }
  };

  const submit = async (
    overrideSubmit?: (ctx: FormSubmitContext<TDef>) => TResult | Promise<TResult>,
  ): Promise<FormSubmitResult<TDef, TResult>> => {
    // Guard against duplicate concurrent submissions
    if (pendingSig.get()) {
      return { ok: false, skipped: true, reason: "pending" };
    }

    const validation = validateCurrent();
    if (!validation.ok) {
      const err = new IvmValidationError({
        message: validation.message,
        table: def.entity,
        issues: [...validation.issues],
      });
      options.onError?.(err);
      return {
        ok: false,
        reason: "validation",
        error: err,
        issues: validation.issues,
        fieldErrors: validation.fieldErrors as ErrorsOf<TDef>,
      };
    }

    const submitFn = overrideSubmit ?? options.submit;
    const capturedRevision = draftRevision;
    const capturedContext = contextValues();

    pendingSig.set(true);
    clearErrors();

    try {
      const value = submitFn
        ? await submitFn({
            input: validation.value as InputOf<TDef>,
            context: capturedContext,
            revision: capturedRevision,
          })
        : (validation.value as unknown as TResult);

      pendingSig.set(false);

      // Only reset draft if neither the draft revision nor target context changed in flight!
      const sameRevision = draftRevision === capturedRevision;
      const sameContext = shallowEqualRecord(contextValues(), capturedContext);
      if (sameRevision && sameContext) {
        if (def.mode === "create") {
          reset();
        } else {
          baseline = { ...baseline, ...(validation.value as Record<string, unknown>) };
          recomputeFormDirty();
        }
      }

      options.onSuccess?.(value);
      return {
        ok: true,
        value,
        input: validation.value as InputOf<TDef>,
        context: capturedContext,
      };
    } catch (error) {
      pendingSig.set(false);
      const { message, issues, fieldErrors } = extractErrorDetails(error);
      const sameRevision = draftRevision === capturedRevision;
      const sameContext = shallowEqualRecord(contextValues(), capturedContext);
      if (sameRevision && sameContext) {
        applyFieldErrors(fieldErrors, message);
      }
      options.onError?.(error);
      return {
        ok: false,
        reason: "error",
        error,
        issues,
        fieldErrors: fieldErrors as ErrorsOf<TDef>,
      };
    }
  };

  return {
    id: instanceId,
    def,
    fields: Object.freeze(fieldsRecord) as HeadlessForm<TDef, TResult>["fields"],
    pending: pendingSig.live,
    error: errorSig.live,
    errors: errorsSig.live as LiveValue<ErrorsOf<TDef>>,
    dirty: dirtySig.live,
    revision: () => draftRevision,
    values,
    contextValues,
    contextInputs,
    attrs() {
      return {
        id: instanceId,
        method: "post" as const,
        action: def.actionUrl,
        noValidate: true as const,
        onSubmit: async (event?: any) => {
          event?.preventDefault?.();
          captureAutofillFromEvent(event);
          return submit();
        },
      };
    },
    validate: validateCurrent,
    submit,
    reset,
    dispose() {
      unsubDraft?.();
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Headless Filter & URL Contract (`defineModelFilters` + `createFilters`)
// ---------------------------------------------------------------------------

export interface SearchFilterConfig<TFilterField extends string = string> {
  readonly fields: readonly TFilterField[];
  readonly urlKey?: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly defaultValue?: string;
}

export interface FieldFilterConfig {
  /**
   * Include an "all" sentinel option.
   * Pass `true` for automatic collision-free sentinel (`"all"`, or `"__all__"` if `"all"` is a real enum member),
   * or pass an explicit custom sentinel string (e.g. `"__any__"`).
   */
  readonly all?: boolean | string;
  readonly allLabel?: string;
  readonly urlKey?: string;
  readonly label?: string;
  readonly defaultValue?: string | number | boolean;
  readonly optionLabels?: Readonly<Record<string, string>>;
}

export type ModelFiltersConfig<TFilterField extends string = string> = {
  readonly search?: SearchFilterConfig<TFilterField>;
} & {
  readonly [K in TFilterField]?: true | FieldFilterConfig;
};

type ResolveAllSentinel<TEnum, TAll> = TAll extends string
  ? TAll
  : TAll extends true
    ? "all" extends TEnum
      ? "__all__"
      : "all"
    : never;

type FilterFieldValueType<TRow extends object, K extends keyof TRow, TCfg> = TCfg extends {
  readonly all: infer TAll;
}
  ? TAll extends false | undefined
    ? TRow[K]
    : ResolveAllSentinel<TRow[K], TAll> | TRow[K]
  : TRow[K];

export type FilterStateFromConfig<TRow extends object, TConfig> = {
  -readonly [K in keyof TConfig & string]: K extends "search"
    ? string
    : K extends keyof TRow
      ? FilterFieldValueType<TRow, K, TConfig[K]>
      : never;
};

export interface ResolvedFilterFieldMeta {
  readonly name: string;
  readonly kind: "search" | PublishedFieldMeta["kind"];
  readonly label: string;
  readonly placeholder?: string;
  readonly urlKey: string;
  readonly defaultValue: unknown;
  readonly allValue?: string;
  readonly searchFields?: readonly string[];
  readonly enumValues?: readonly string[];
  readonly options: readonly FormFieldOption[];
}

export interface ModelFiltersDef<
  TRow extends object = Record<string, any>,
  TState extends Record<string, any> = Record<string, any>,
> {
  readonly __uivmModelFilters: true;
  readonly entity: string;
  readonly fieldNames: readonly (keyof TState & string)[];
  readonly fields: Readonly<Record<string, ResolvedFilterFieldMeta>>;
  readonly defaults: Readonly<TState>;
  readonly urlQuery: QueryCodecMap<TState>;
  parseUrl(urlOrSearch: string): TState;
  formatUrl(state: Readonly<TState>, baseUrl?: string): string;
  matches(row: Readonly<TRow>, state: Readonly<TState>): boolean;
  readonly __state?: TState;
  readonly __row?: TRow;
}

export type FilterOf<F> = F extends ModelFiltersDef<any, infer TState> ? TState : never;

function resolveCollisionFreeAllSentinel(
  enumValues: readonly string[] | undefined,
  allOpt: boolean | string | undefined,
  fieldName: string,
): string | undefined {
  if (!allOpt) return undefined;
  const members = new Set(enumValues ?? []);
  if (typeof allOpt === "string") {
    if (members.has(allOpt)) {
      throw new Error(
        `defineModelFilters: explicit all sentinel "${allOpt}" collides with an existing enum member on field "${fieldName}"`,
      );
    }
    return allOpt;
  }
  if (!members.has("all")) return "all";
  if (!members.has("__all__")) return "__all__";
  let idx = 1;
  while (members.has(`__uivm_all_${idx}__`)) idx++;
  return `__uivm_all_${idx}__`;
}

export function defineModelFilters<
  TRow extends object,
  TFilterField extends keyof TRow & string,
  const TConfig extends ModelFiltersConfig<TFilterField>,
>(
  model: ConfiguredDrizzleModel<any, any>,
  entity: string,
  config: TConfig,
): ModelFiltersDef<TRow, FilterStateFromConfig<TRow, TConfig>> {
  const rt = getEntityRuntime(model, entity, "defineModelFilters");
  const allowedFilter = rt.publishSets.filter;

  const fieldNames: string[] = [];
  const fieldsMeta: Record<string, ResolvedFilterFieldMeta> = {};
  const defaults: Record<string, unknown> = {};
  const urlQuery: Record<string, UrlParamCodec<any>> = {};

  for (const [key, rawCfg] of Object.entries(config as Record<string, any>)) {
    if (rawCfg === undefined || rawCfg === false) continue;

    if (key === "search") {
      const searchCfg = rawCfg as SearchFilterConfig<string>;
      if (!Array.isArray(searchCfg.fields) || searchCfg.fields.length === 0) {
        throw new TypeError(`defineModelFilters(${entity}): search.fields must be a non-empty array`);
      }
      for (const sf of searchCfg.fields) {
        if (!allowedFilter.has(sf)) {
          throw new Error(
            `defineModelFilters(${entity}): search field "${sf}" is not listed in publish.filter`,
          );
        }
      }
      const urlKey = searchCfg.urlKey ?? "search";
      const defaultValue = searchCfg.defaultValue ?? "";
      fieldNames.push("search");
      defaults.search = defaultValue;
      urlQuery.search = urlParam.string(defaultValue, { key: urlKey });
      fieldsMeta.search = Object.freeze({
        name: "search",
        kind: "search",
        label: searchCfg.label ?? "Search",
        ...(searchCfg.placeholder !== undefined ? { placeholder: searchCfg.placeholder } : {}),
        urlKey,
        defaultValue,
        searchFields: Object.freeze([...searchCfg.fields]),
        options: Object.freeze([]),
      });
      continue;
    }

    if (!allowedFilter.has(key)) {
      throw new Error(
        `defineModelFilters(${entity}): field "${key}" is not listed in publish.filter. ` +
          `Private or non-filterable columns cannot be exposed in filters.`,
      );
    }

    const pubField = rt.publishedFields[key];
    if (!pubField) {
      throw new Error(`defineModelFilters(${entity}): field "${key}" metadata is missing`);
    }

    const cfg: FieldFilterConfig = rawCfg === true ? {} : rawCfg;
    const urlKey = cfg.urlKey ?? key;
    const label = cfg.label ?? pubField.presentation.label ?? humanizeFieldName(key);

    if (pubField.kind === "enum" && pubField.enumValues && pubField.enumValues.length > 0) {
      const allValue = resolveCollisionFreeAllSentinel(pubField.enumValues, cfg.all, key);
      const allowedValues = allValue !== undefined ? [allValue, ...pubField.enumValues] : [...pubField.enumValues];
      const defaultValue =
        cfg.defaultValue !== undefined
          ? String(cfg.defaultValue)
          : allValue !== undefined
            ? allValue
            : pubField.enumValues[0]!;
      if (!allowedValues.includes(defaultValue)) {
        throw new Error(
          `defineModelFilters(${entity}): invalid defaultValue "${defaultValue}" for enum filter "${key}"`,
        );
      }

      const optionLabels = {
        ...(pubField.presentation.optionLabels ?? {}),
        ...(cfg.optionLabels ?? {}),
      };
      const enumOpts = buildOptionsFromEnum(pubField.enumValues, optionLabels);
      const options: FormFieldOption[] =
        allValue !== undefined
          ? [Object.freeze({ value: allValue, label: cfg.allLabel ?? "All" }), ...enumOpts]
          : [...enumOpts];

      fieldNames.push(key);
      defaults[key] = defaultValue;
      urlQuery[key] = urlParam.enum(
        allowedValues as [string, ...string[]],
        defaultValue,
        { key: urlKey },
      );
      fieldsMeta[key] = Object.freeze({
        name: key,
        kind: "enum",
        label,
        urlKey,
        defaultValue,
        ...(allValue !== undefined ? { allValue } : {}),
        enumValues: pubField.enumValues,
        options: Object.freeze(options),
      });
    } else if (pubField.kind === "boolean") {
      const allValue = cfg.all ? (typeof cfg.all === "string" ? cfg.all : "all") : undefined;
      if (allValue !== undefined) {
        const defaultValue = cfg.defaultValue !== undefined ? String(cfg.defaultValue) : allValue;
        const allowed = [allValue, "true", "false"] as [string, ...string[]];
        fieldNames.push(key);
        defaults[key] = defaultValue;
        urlQuery[key] = urlParam.enum(allowed, defaultValue, { key: urlKey });
        fieldsMeta[key] = Object.freeze({
          name: key,
          kind: "boolean",
          label,
          urlKey,
          defaultValue,
          allValue,
          options: Object.freeze([
            Object.freeze({ value: allValue, label: cfg.allLabel ?? "All" }),
            Object.freeze({ value: "true", label: cfg.optionLabels?.true ?? "Yes" }),
            Object.freeze({ value: "false", label: cfg.optionLabels?.false ?? "No" }),
          ]),
        });
      } else {
        const defaultValue = Boolean(cfg.defaultValue ?? false);
        fieldNames.push(key);
        defaults[key] = defaultValue;
        urlQuery[key] = urlParam.boolean(defaultValue, { key: urlKey });
        fieldsMeta[key] = Object.freeze({
          name: key,
          kind: "boolean",
          label,
          urlKey,
          defaultValue,
          options: Object.freeze([]),
        });
      }
    } else if (pubField.kind === "number") {
      const defaultValue = typeof cfg.defaultValue === "number" ? cfg.defaultValue : 0;
      fieldNames.push(key);
      defaults[key] = defaultValue;
      urlQuery[key] = urlParam.number(defaultValue, { key: urlKey });
      fieldsMeta[key] = Object.freeze({
        name: key,
        kind: "number",
        label,
        urlKey,
        defaultValue,
        options: Object.freeze([]),
      });
    } else {
      const allValue = cfg.all ? (typeof cfg.all === "string" ? cfg.all : "all") : undefined;
      const defaultValue =
        cfg.defaultValue !== undefined ? String(cfg.defaultValue) : (allValue ?? "");
      fieldNames.push(key);
      defaults[key] = defaultValue;
      urlQuery[key] = urlParam.string(defaultValue, { key: urlKey });
      fieldsMeta[key] = Object.freeze({
        name: key,
        kind: pubField.kind,
        label,
        urlKey,
        defaultValue,
        ...(allValue !== undefined ? { allValue } : {}),
        options: Object.freeze([]),
      });
    }
  }

  const frozenDefaults = Object.freeze(defaults);

  const parseUrl = (urlOrSearch: string): Record<string, unknown> => {
    const normalizedInput = urlOrSearch.startsWith("?") ? `/${urlOrSearch}` : urlOrSearch;
    const url = new URL(normalizedInput, "http://uivm.local");
    const next: Record<string, unknown> = { ...frozenDefaults };
    for (const name of fieldNames) {
      const codec = urlQuery[name]!;
      const paramKey = codec.key ?? name;
      const all = url.searchParams.getAll(paramKey);
      const raw = all.length > 0 ? all[0]! : null;
      next[name] = codec.decode(raw, all);
    }
    return next;
  };

  const formatUrl = (state: Readonly<Record<string, unknown>>, baseUrl = "/"): string => {
    const url = new URL(baseUrl, "http://uivm.local");
    const params = new URLSearchParams(url.searchParams);
    for (const name of fieldNames) {
      const codec = urlQuery[name]!;
      const paramKey = codec.key ?? name;
      params.delete(paramKey);
      const val = state[name];
      if (Object.is(val, codec.defaultValue)) continue;
      const encoded = codec.encode(val);
      if (encoded === null) continue;
      if (Array.isArray(encoded)) {
        for (const item of encoded) params.append(paramKey, item);
      } else {
        params.set(paramKey, String(encoded));
      }
    }
    const qs = params.toString();
    return `${url.pathname}${qs ? `?${qs}` : ""}${url.hash}`;
  };

  const matches = (row: Readonly<Record<string, unknown>>, state: Readonly<Record<string, unknown>>): boolean => {
    for (const name of fieldNames) {
      const meta = fieldsMeta[name]!;
      const filterVal = state[name];

      if (meta.kind === "search") {
        const needle = typeof filterVal === "string" ? filterVal.trim().toLowerCase() : "";
        if (!needle) continue;
        const matched = (meta.searchFields ?? []).some((field) => {
          const cell = row[field];
          return cell !== null && cell !== undefined && String(cell).toLowerCase().includes(needle);
        });
        if (!matched) return false;
        continue;
      }

      if (meta.allValue !== undefined && Object.is(filterVal, meta.allValue)) {
        continue;
      }

      if (meta.kind === "boolean" && meta.allValue !== undefined) {
        const expected = filterVal === "true";
        if (Boolean(row[name]) !== expected) return false;
        continue;
      }

      if (meta.kind === "string" && filterVal === "") {
        continue;
      }

      if (!Object.is(row[name], filterVal)) {
        return false;
      }
    }
    return true;
  };

  return Object.freeze({
    __uivmModelFilters: true,
    entity,
    fieldNames: Object.freeze([...fieldNames]),
    fields: Object.freeze(fieldsMeta),
    defaults: frozenDefaults,
    urlQuery: Object.freeze(urlQuery),
    parseUrl,
    formatUrl,
    matches,
  }) as unknown as ModelFiltersDef<TRow, FilterStateFromConfig<TRow, TConfig>>;
}

export interface CreateFiltersOptions<TState extends Record<string, any>> {
  readonly initial?: Partial<TState>;
  readonly singleton?: DraftStoreLike<TState>;
  readonly syncUrl?: boolean;
  readonly urlAdapter?: UrlAdapter;
  readonly history?: "push" | "replace";
}

export interface FilterFieldHandle<V = unknown> {
  readonly name: string;
  readonly label: string;
  readonly urlKey: string;
  readonly allValue?: string;
  readonly options: readonly FormFieldOption[];
  readonly value: LiveValue<V>;
  set(nextValue: V): void;
  reset(): void;
}

export type HeadlessFilters<TDef extends ModelFiltersDef<any, any>> = {
  readonly def: TDef;
  readonly state: LiveValue<Readonly<FilterOf<TDef>>>;
  readonly isDefault: LiveValue<boolean>;
  readonly fields: {
    readonly [K in keyof FilterOf<TDef> & string]: FilterFieldHandle<FilterOf<TDef>[K]>;
  };
  set(partial: Partial<FilterOf<TDef>>): void;
  reset(): void;
  matches(row: Readonly<TDef extends ModelFiltersDef<infer R, any> ? R : Record<string, any>>): boolean;
  filterRows<R extends TDef extends ModelFiltersDef<infer Row, any> ? Row : Record<string, any>>(
    rows: readonly R[],
  ): R[];
  href(partial?: Partial<FilterOf<TDef>>, baseUrl?: string): string;
  dispose(): void;
} & {
  readonly [K in keyof FilterOf<TDef> & string]: FilterFieldHandle<FilterOf<TDef>[K]>;
};

export function createFilters<TDef extends ModelFiltersDef<any, any>>(
  def: TDef,
  options: CreateFiltersOptions<FilterOf<TDef>> = {},
): HeadlessFilters<TDef> {
  const adapter = options.syncUrl ? (options.urlAdapter ?? createBrowserUrlAdapter()) : undefined;
  const historyMode = options.history ?? "replace";

  const initialState: Record<string, unknown> = {
    ...(def.defaults as Record<string, unknown>),
    ...(adapter ? (def.parseUrl(adapter.getUrl()) as Record<string, unknown>) : {}),
    ...(options.singleton ? (options.singleton.get() as Record<string, unknown>) : {}),
    ...(options.initial ? (options.initial as Record<string, unknown>) : {}),
  };

  const stateSig = makeSignal<Record<string, unknown>>(Object.freeze({ ...initialState }));
  const isDefaultSig = makeSignal(shallowEqualRecord(initialState, def.defaults as Record<string, unknown>));
  const fieldSignals = new Map<string, InternalSignal<unknown>>();

  for (const name of def.fieldNames) {
    fieldSignals.set(name, makeSignal(initialState[name]));
  }

  let applyingExternal = false;

  const commitState = (next: Record<string, unknown>, syncUrlNow: boolean) => {
    const frozen = Object.freeze({ ...next });
    stateSig.set(frozen);
    isDefaultSig.set(shallowEqualRecord(frozen, def.defaults as Record<string, unknown>));
    for (const name of def.fieldNames) {
      fieldSignals.get(name)!.set(frozen[name]);
    }
    if (!applyingExternal && options.singleton) {
      applyingExternal = true;
      try {
        options.singleton.set(frozen as Partial<FilterOf<TDef>>);
      } finally {
        applyingExternal = false;
      }
    }
    if (syncUrlNow && adapter) {
      const currentUrl = adapter.getUrl();
      const targetUrl = def.formatUrl(frozen as FilterOf<TDef>, currentUrl);
      if (targetUrl !== currentUrl) {
        if (historyMode === "push") adapter.push(targetUrl);
        else adapter.replace(targetUrl);
      }
    }
  };

  const unsubSingleton = options.singleton?.subscribe?.((next) => {
    if (applyingExternal) return;
    applyingExternal = true;
    try {
      commitState({ ...stateSig.get(), ...(next as Record<string, unknown>) }, true);
    } finally {
      applyingExternal = false;
    }
  });

  const unsubUrl = adapter?.subscribe((url) => {
    applyingExternal = true;
    try {
      commitState(def.parseUrl(url) as Record<string, unknown>, false);
    } finally {
      applyingExternal = false;
    }
  });

  const set = (partial: Partial<FilterOf<TDef>>) => {
    commitState({ ...stateSig.get(), ...(partial as Record<string, unknown>) }, true);
  };

  const reset = () => {
    commitState({ ...(def.defaults as Record<string, unknown>) }, true);
  };

  const fieldsMap: Record<string, FilterFieldHandle<any>> = {};
  for (const name of def.fieldNames) {
    const meta = def.fields[name]!;
    const sig = fieldSignals.get(name)!;
    fieldsMap[name] = Object.freeze({
      name,
      label: meta.label,
      urlKey: meta.urlKey,
      ...(meta.allValue !== undefined ? { allValue: meta.allValue } : {}),
      options: meta.options,
      value: sig.live,
      set(nextValue: unknown) {
        set({ [name]: nextValue } as Partial<FilterOf<TDef>>);
      },
      reset() {
        set({ [name]: meta.defaultValue } as Partial<FilterOf<TDef>>);
      },
    });
  }

  const handle: Record<string, unknown> = {
    def,
    state: stateSig.live,
    isDefault: isDefaultSig.live,
    fields: Object.freeze(fieldsMap),
    set,
    reset,
    matches(row: Readonly<Record<string, unknown>>) {
      return def.matches(row, stateSig.get());
    },
    filterRows(rows: readonly Record<string, unknown>[]) {
      const cur = stateSig.get();
      return rows.filter((row) => def.matches(row, cur));
    },
    href(partial?: Partial<FilterOf<TDef>>, baseUrl?: string) {
      const merged = { ...stateSig.get(), ...((partial ?? {}) as Record<string, unknown>) };
      return def.formatUrl(merged as FilterOf<TDef>, baseUrl ?? adapter?.getUrl() ?? "/");
    },
    dispose() {
      unsubSingleton?.();
      unsubUrl?.();
    },
  };

  const reserved = new Set(Object.keys(handle));
  for (const name of def.fieldNames) {
    if (!reserved.has(name)) {
      handle[name] = fieldsMap[name];
    }
  }

  return handle as unknown as HeadlessFilters<TDef>;
}

// ---------------------------------------------------------------------------
// 3. Headless Grid, `toTanStackColumns`, & `defineResource`
// ---------------------------------------------------------------------------

export interface GridColumnConfig<V = unknown, Row extends object = any> {
  readonly label?: string;
  readonly editable?: boolean;
  readonly sortable?: boolean;
  readonly control?: FieldControlKind;
  readonly optionLabels?: Readonly<Record<string, string>>;
  readonly render?: (value: V, row: Readonly<Row>) => unknown;
}

export interface ModelGridConfig<
  TRow extends object = Record<string, any>,
  TReadField extends keyof TRow & string = keyof TRow & string,
> {
  readonly columns: {
    readonly [K in TReadField]?: true | GridColumnConfig<TRow[K], TRow>;
  };
  /** Extra published read fields required for links/actions (e.g. `projectId`) without showing as columns. */
  readonly hiddenDeps?: readonly TReadField[];
  readonly selectable?: boolean;
  readonly pagination?: number;
}

export interface ModelGridColumnDef<Row extends object = Record<string, any>, K extends keyof Row & string = any> {
  readonly key: K;
  readonly label: string;
  readonly kind: PublishedFieldMeta["kind"];
  readonly editable: boolean;
  readonly sortable: boolean;
  readonly control: FieldControlKind;
  readonly options: readonly FormFieldOption[];
  readonly render?: (value: Row[K], row: Readonly<Row>) => unknown;
  accessor(row: Readonly<Row>): Row[K];
}

export interface GridSelectionHandle {
  /** Explicitly scoped to loaded rows (never conflated with "all matching server rows"). */
  readonly scope: "loaded";
  readonly selectedKeys: LiveValue<readonly string[]>;
  isSelected(key: string): boolean;
  toggle(key: string): void;
  select(keys: readonly string[]): void;
  clear(): void;
}

export interface ModelGridDef<Row extends object = Record<string, any>> {
  readonly __uivmModelGrid: true;
  readonly entity: string;
  readonly keyColumn: string;
  readonly getKey: (row: Readonly<Row>) => string | number;
  readonly columns: readonly ModelGridColumnDef<Row>[];
  readonly requiredProjection: readonly (keyof Row & string)[];
  readonly editableFields: readonly (keyof Row & string)[];
  readonly sortableFields: readonly (keyof Row & string)[];
  readonly hiddenDeps: readonly (keyof Row & string)[];
  readonly selectable: boolean;
  readonly pagination?: number;
  createSelection(): GridSelectionHandle;
  validateCell<K extends keyof Row & string>(field: K, value: unknown): FieldValidationResult<Row[K]>;
}

export function defineModelGrid<
  TRow extends object,
  TReadField extends keyof TRow & string,
>(
  model: ConfiguredDrizzleModel<any, any>,
  entity: string,
  config: ModelGridConfig<TRow, TReadField>,
): ModelGridDef<TRow> {
  const rt = getEntityRuntime(model, entity, "defineModelGrid");
  const columns: ModelGridColumnDef<TRow>[] = [];
  const editableFields: string[] = [];
  const sortableFields: string[] = [];
  const projectionSet = new Set<string>([rt.normalized.keyColumn]);

  for (const [colKey, rawSpec] of Object.entries(config.columns as Record<string, any>)) {
    if (!rawSpec) continue;
    if (!rt.publishSets.read.has(colKey)) {
      throw new Error(
        `defineModelGrid(${entity}): column "${colKey}" is not listed in publish.read. ` +
          `Private columns cannot be exposed in grids.`,
      );
    }
    const spec: GridColumnConfig<any, TRow> = rawSpec === true ? {} : rawSpec;
    const pubField = rt.publishedFields[colKey];
    if (!pubField) {
      throw new Error(`defineModelGrid(${entity}): field "${colKey}" metadata is missing`);
    }

    const editable = spec.editable === true;
    if (editable && !rt.publishSets.patch.has(colKey)) {
      throw new Error(
        `defineModelGrid(${entity}): column "${colKey}" cannot be marked editable because it is not in publish.patch`,
      );
    }

    const canSort = rt.publishSets.sort.has(colKey);
    if (spec.sortable === true && !canSort) {
      throw new Error(
        `defineModelGrid(${entity}): column "${colKey}" cannot be marked sortable because it is not in publish.sort`,
      );
    }
    const sortable = spec.sortable ?? canSort;

    const optionLabels = {
      ...(pubField.presentation.optionLabels ?? {}),
      ...(spec.optionLabels ?? {}),
    };
    const options = buildOptionsFromEnum(pubField.enumValues, optionLabels);

    columns.push(
      Object.freeze({
        key: colKey as keyof TRow & string,
        label: spec.label ?? pubField.presentation.label ?? humanizeFieldName(colKey),
        kind: pubField.kind,
        editable,
        sortable,
        control: spec.control ?? pubField.presentation.control,
        options,
        ...(spec.render ? { render: spec.render } : {}),
        accessor: (row: Readonly<TRow>) => (row as Record<string, unknown>)[colKey] as any,
      }),
    );

    projectionSet.add(colKey);
    if (editable) editableFields.push(colKey);
    if (sortable) sortableFields.push(colKey);
  }

  const hiddenDeps: string[] = [];
  for (const dep of config.hiddenDeps ?? []) {
    if (!rt.publishSets.read.has(dep)) {
      throw new Error(
        `defineModelGrid(${entity}): hiddenDep "${dep}" is not listed in publish.read`,
      );
    }
    projectionSet.add(dep);
    hiddenDeps.push(dep);
  }

  return Object.freeze({
    __uivmModelGrid: true,
    entity,
    keyColumn: rt.normalized.keyColumn,
    getKey: (row: Readonly<TRow>) => rt.getKey(row as Record<string, unknown>),
    columns: Object.freeze(columns),
    requiredProjection: Object.freeze([...projectionSet]) as readonly (keyof TRow & string)[],
    editableFields: Object.freeze(editableFields) as readonly (keyof TRow & string)[],
    sortableFields: Object.freeze(sortableFields) as readonly (keyof TRow & string)[],
    hiddenDeps: Object.freeze(hiddenDeps) as readonly (keyof TRow & string)[],
    selectable: config.selectable === true,
    ...(config.pagination !== undefined ? { pagination: config.pagination } : {}),
    createSelection(): GridSelectionHandle {
      const selected = new Set<string>();
      const sig = makeSignal<readonly string[]>(Object.freeze([]));
      const sync = () => sig.set(Object.freeze([...selected]));
      return {
        scope: "loaded",
        selectedKeys: sig.live,
        isSelected: (key) => selected.has(key),
        toggle(key) {
          if (selected.has(key)) selected.delete(key);
          else selected.add(key);
          sync();
        },
        select(keys) {
          for (const k of keys) selected.add(k);
          sync();
        },
        clear() {
          if (selected.size === 0) return;
          selected.clear();
          sync();
        },
      };
    },
    validateCell<K extends keyof TRow & string>(field: K, value: unknown): FieldValidationResult<TRow[K]> {
      if (!rt.publishSets.patch.has(field)) {
        const msg = `Field "${field}" is not editable (not in publish.patch).`;
        return {
          ok: false,
          issues: [{ path: field, message: msg }],
          fieldErrors: { [field]: msg },
          message: msg,
        };
      }
      const issues = rt.validateFieldValue(field, value);
      if (issues.length > 0) {
        return {
          ok: false,
          issues,
          fieldErrors: { [field]: issues[0]!.message },
          message: issues.map((i) => i.message).join("; "),
        };
      }
      return {
        ok: true,
        value: value as TRow[K],
        issues: [],
        fieldErrors: {},
      };
    },
  });
}

/**
 * Structural TanStack Table v8 `ColumnDef`-compatible descriptor (zero runtime
 * dependency on `@tanstack/react-table`).
 */
export interface TanStackColumnDefLike<Row extends object = Record<string, any>> {
  readonly id: string;
  readonly accessorKey: keyof Row & string;
  readonly accessorFn: (row: Row) => unknown;
  readonly header: string;
  readonly enableSorting: boolean;
  readonly meta: {
    readonly kind: PublishedFieldMeta["kind"];
    readonly editable: boolean;
    readonly control: FieldControlKind;
    readonly options: readonly FormFieldOption[];
    readonly render?: (value: any, row: Readonly<Row>) => unknown;
  };
}

/**
 * Adapts a headless `ModelGridDef` into TanStack Table v8-compatible column
 * definitions with zero `@tanstack/react-table` runtime dependency.
 */
export function toTanStackColumns<Row extends object>(
  grid: ModelGridDef<Row>,
): readonly TanStackColumnDefLike<Row>[] {
  return Object.freeze(
    grid.columns.map((col) =>
      Object.freeze({
        id: col.key,
        accessorKey: col.key,
        accessorFn: (row: Row) => col.accessor(row),
        header: col.label,
        enableSorting: col.sortable,
        meta: Object.freeze({
          kind: col.kind,
          editable: col.editable,
          control: col.control,
          options: col.options,
          ...(col.render ? { render: col.render } : {}),
        }),
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Headless Resource Composer (`defineResource` / `resource`)
// ---------------------------------------------------------------------------

export interface ResourceListConfig<Row extends object = Record<string, any>> {
  readonly grid?: ModelGridDef<Row>;
  readonly filters?: ModelFiltersDef<Row, any>;
}

export interface ResourceDetailConfig {
  readonly as?: unknown;
  readonly fields?: readonly string[];
}

export interface ResourcePolicies {
  /** Destructive deletes are NEVER auto-published; must be explicitly enabled. Defaults to `false`. */
  readonly allowDelete?: boolean;
  readonly requireContext?: readonly string[];
}

export interface ResourceConfig<
  Row extends object = Record<string, any>,
  TCreate extends ModelFormDef<Row, any, any, "create"> | undefined = undefined,
  TEdit extends ModelFormDef<Row, any, any, "edit"> | undefined = undefined,
> {
  readonly entity?: string;
  readonly list?: ResourceListConfig<Row>;
  readonly create?: TCreate;
  readonly edit?: TEdit;
  readonly detail?: ResourceDetailConfig;
  readonly policies?: ResourcePolicies;
}

export interface ResourceDef<
  Row extends object = Record<string, any>,
  TCreate extends ModelFormDef<Row, any, any, "create"> | undefined = undefined,
  TEdit extends ModelFormDef<Row, any, any, "edit"> | undefined = undefined,
> {
  readonly __uivmResource: true;
  readonly entity: string;
  readonly table: unknown;
  readonly list?: ResourceListConfig<Row>;
  readonly create?: TCreate;
  readonly edit?: TEdit;
  readonly detail?: ResourceDetailConfig;
  readonly policies: Readonly<{
    readonly allowDelete: boolean;
    readonly requireContext: readonly string[];
  }>;
  readonly capabilities: Readonly<{
    readonly list: boolean;
    readonly create: boolean;
    readonly edit: boolean;
    readonly detail: boolean;
    readonly delete: boolean;
  }>;
  readonly projection: readonly string[];
  withOverride(
    overrides: Partial<ResourceConfig<Row, any, any>>,
  ): ResourceDef<Row, any, any>;
}

/**
 * Composes headless list (grid + filters), create form, edit form, and detail
 * contracts for an entity without auto-publishing routes or destructive endpoints.
 */
export function defineResource<
  Row extends object = Record<string, any>,
  TCreate extends ModelFormDef<Row, any, any, "create"> | undefined = undefined,
  TEdit extends ModelFormDef<Row, any, any, "edit"> | undefined = undefined,
>(
  tableOrModel: unknown,
  config: ResourceConfig<Row, TCreate, TEdit>,
): ResourceDef<Row, TCreate, TEdit> {
  let entityName = config.entity;
  let resolvedTable: unknown = tableOrModel;

  if (tableOrModel && typeof tableOrModel === "object") {
    if ("__ivmTable" in tableOrModel) {
      entityName = entityName ?? (tableOrModel as { __ivmTable: { name: string } }).__ivmTable.name;
    } else if ("tables" in tableOrModel && entityName) {
      const tables = (tableOrModel as { tables: Record<string, unknown> }).tables;
      if (!(entityName in tables)) {
        throw new TypeError(`defineResource: unknown entity "${entityName}" on model`);
      }
      resolvedTable = tables[entityName];
    }
  }

  entityName = entityName ?? config.list?.grid?.entity ?? config.create?.entity ?? config.edit?.entity;
  if (!entityName) {
    throw new TypeError("defineResource: could not infer entity name; pass a table or config.entity");
  }

  // Verify entity alignment across composed pieces
  for (const [pieceName, piece] of [
    ["list.grid", config.list?.grid],
    ["list.filters", config.list?.filters],
    ["create", config.create],
    ["edit", config.edit],
  ] as const) {
    if (piece && piece.entity !== entityName) {
      throw new Error(
        `defineResource(${entityName}): ${pieceName} targets entity "${piece.entity}" instead of "${entityName}"`,
      );
    }
  }

  const allowDelete = config.policies?.allowDelete === true;
  const requireContext = Object.freeze([...(config.policies?.requireContext ?? [])]);

  const projectionSet = new Set<string>();
  for (const f of config.list?.grid?.requiredProjection ?? []) projectionSet.add(f);
  for (const f of config.detail?.fields ?? []) projectionSet.add(f);

  const def: ResourceDef<Row, TCreate, TEdit> = {
    __uivmResource: true,
    entity: entityName,
    table: resolvedTable,
    ...(config.list ? { list: Object.freeze({ ...config.list }) } : {}),
    ...(config.create ? { create: config.create } : {}),
    ...(config.edit ? { edit: config.edit } : {}),
    ...(config.detail ? { detail: Object.freeze({ ...config.detail }) } : {}),
    policies: Object.freeze({
      allowDelete,
      requireContext,
    }),
    capabilities: Object.freeze({
      list: Boolean(config.list),
      create: Boolean(config.create),
      edit: Boolean(config.edit),
      detail: Boolean(config.detail),
      delete: allowDelete,
    }),
    projection: Object.freeze([...projectionSet]),
    withOverride(overrides) {
      return defineResource(tableOrModel, {
        ...config,
        ...overrides,
        list: overrides.list ? { ...(config.list ?? {}), ...overrides.list } : config.list,
        policies: overrides.policies
          ? { ...(config.policies ?? {}), ...overrides.policies }
          : config.policies,
      });
    },
  };

  return Object.freeze(def);
}

/** Ergonomic alias for `defineResource`. */
export const resource = defineResource;
