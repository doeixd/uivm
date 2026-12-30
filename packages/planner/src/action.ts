/**
 * Typed non-CRUD server actions (`defineAction` / `implementAction`).
 *
 * Strictly browser-safe: zero server runtime imports (type-only import for
 * `IvmServer`), so `defineAction` can live in shared modules bundled into
 * browser apps with zero server bleed.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { IvmValidationError, Schema, type ValidationIssue } from "@doeixd/uivm-core";
import type { IvmServer } from "./server.js";

export type ActionSchemaInput<Out, In = Out> =
  | StandardSchemaV1<In, Out>
  | Schema.Codec<Out, In, never, never>;

export interface ActionDef<Input = unknown, Output = unknown> {
  readonly __ivmAction: true;
  readonly name: string;
  readonly input?: StandardSchemaV1<any, Input>;
  readonly output?: StandardSchemaV1<any, Output>;
  /**
   * Offline policy: defaults to `false` (rejects immediately with `IvmOfflineError`
   * when offline to avoid duplicate side effects like double-charging or double-emailing).
   * Set `true` only for explicitly idempotent commands safe to queue and replay.
   */
  readonly idempotent: boolean;
  readonly __input?: Input;
  readonly __output?: Output;
}

export interface DefineActionConfig<Input = unknown, Output = unknown> {
  readonly name: string;
  readonly input?: ActionSchemaInput<Input, any>;
  readonly output?: ActionSchemaInput<Output, any>;
  readonly idempotent?: boolean;
}

export interface ActionAuthorizeContext<Input = unknown> {
  readonly input: Input;
  readonly session: unknown;
}

export interface ActionHandlerContext<Input = unknown> {
  readonly input: Input;
  readonly server: IvmServer;
  readonly session: unknown;
}

export interface ActionImpl<Input = any, Output = any> {
  readonly __ivmActionImpl: true;
  readonly def: ActionDef<Input, Output>;
  readonly authorize?: (ctx: ActionAuthorizeContext<Input>) => boolean | Promise<boolean>;
  readonly handler: (ctx: ActionHandlerContext<Input>) => Output | Promise<Output>;
}

export interface ImplementActionOptions<Input, Output> {
  readonly authorize?: (ctx: ActionAuthorizeContext<Input>) => boolean | Promise<boolean>;
  readonly handler: (ctx: ActionHandlerContext<Input>) => Output | Promise<Output>;
}

function normalizeActionSchema<Out, In = Out>(
  schema: ActionSchemaInput<Out, In> | undefined,
): StandardSchemaV1<In, Out> | undefined {
  if (!schema || (typeof schema !== "object" && typeof schema !== "function")) return undefined;
  if ("~standard" in schema) return schema as StandardSchemaV1<In, Out>;
  if (Schema.isSchema(schema)) {
    return Schema.toStandardSchemaV1(schema as any) as unknown as StandardSchemaV1<In, Out>;
  }
  return undefined;
}

/**
 * Declares a typed, browser-safe server action descriptor (name, optional
 * Standard Schema / Effect Schema input & output validators, and idempotency flag).
 */
export function defineAction<Input = unknown, Output = unknown>(
  config: DefineActionConfig<Input, Output>,
): ActionDef<Input, Output> {
  const inputSchema = normalizeActionSchema(config.input);
  const outputSchema = normalizeActionSchema(config.output);
  return {
    __ivmAction: true,
    name: config.name,
    ...(inputSchema ? { input: inputSchema } : {}),
    ...(outputSchema ? { output: outputSchema } : {}),
    idempotent: config.idempotent ?? false,
  };
}

/**
 * Pure descriptor helper pairing an `ActionDef` with its server `handler` and
 * optional `authorize` gate. Passed to `createServer({ actions: [...] })`.
 */
export function implementAction<Input, Output>(
  def: ActionDef<Input, Output>,
  options: ImplementActionOptions<Input, Output>,
): ActionImpl<Input, Output> {
  return {
    __ivmActionImpl: true,
    def,
    ...(options.authorize ? { authorize: options.authorize } : {}),
    handler: options.handler,
  };
}

export function isActionDef(value: unknown): value is ActionDef<any, any> {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __ivmAction?: unknown }).__ivmAction === true
  );
}

/**
 * Effect-style companion namespace for typed server actions:
 * - `Action.make`: alias for `defineAction`
 * - `Action.implement`: alias for `implementAction`
 * - `Action.is`: type guard alias for `isActionDef`
 */
export const Action = {
  make: defineAction,
  implement: implementAction,
  is: isActionDef,
} as const;

/**
 * Validates `value` against a Standard Schema v1 (or Effect Schema) and throws
 * a structured `IvmValidationError` (with `issues`) on failure.
 */
export async function validateActionSchema<T = unknown>(
  schema: ActionSchemaInput<T, any> | StandardSchemaV1<any, T> | undefined,
  value: unknown,
  label: string,
): Promise<T> {
  if (!schema) return value as T;
  const normalized = normalizeActionSchema(schema as ActionSchemaInput<T, any>);
  const standard = normalized?.["~standard"];
  if (!standard || typeof standard.validate !== "function") {
    throw new IvmValidationError({
      message: `Validation failed for ${label}: Invalid Standard Schema`,
    });
  }

  let result: StandardSchemaV1.Result<T>;
  try {
    result = await standard.validate(value);
  } catch (error) {
    if (error instanceof IvmValidationError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new IvmValidationError({
      message: `Validation failed for ${label}: ${msg}`,
      issues: [{ message: msg }],
    });
  }

  if (result && "issues" in result && result.issues) {
    const rawIssues = Array.isArray(result.issues) ? result.issues : [result.issues];
    const issues: ValidationIssue[] = rawIssues.map((issue: any) => {
      const msg = issue && typeof issue.message === "string" ? issue.message : String(issue);
      const path = Array.isArray(issue?.path)
        ? issue.path
            .map((seg: any) =>
              seg && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg),
            )
            .filter(Boolean)
            .join(".")
        : undefined;
      return path ? { path, message: msg } : { message: msg };
    });
    const message = issues.map((i) => i.message).join("; ");
    throw new IvmValidationError({
      message: `Validation failed for ${label}: ${message || "Invalid value"}`,
      ...(issues.length > 0 ? { issues } : {}),
    });
  }

  return (result && "value" in result ? result.value : value) as T;
}
