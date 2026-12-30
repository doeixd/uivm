/**
 * Portable, build-only static analyzer, explain/diff engine, structured
 * diagnostics (`UIVM101`–`UIVM301`), deterministic target compiler
 * (`compileApplication`), and headless CLI (`runUivmCli`) for `@doeixd/uivm/compiler`.
 *
 * Strictly zero dependency on Vite, DOM, browser APIs, or any running database.
 * Uses only Node built-ins (`node:crypto`, `node:fs`, `node:path`) and supports
 * pure in-memory analysis via `options.files` with zero disk I/O.
 *
 * NEVER boots the application, executes user code, connects to SQLite, or
 * invokes user callbacks.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  OPTIMIZER_PROTOCOL_VERSION,
  buildCompiledPlanBundle,
  optimizeApplication,
  stripClientCompiledPlanBundle,
  type CompiledPlanBundle,
  type CompiledViewPlan,
  type FieldDemand,
  type FieldDemandConsumerKind,
  type FieldDemandInclude,
  type MergedCutClientRefinement,
  type MergedCutPlan,
  type OptimizationReport,
  type OptimizeApplicationOptions,
  type OptimizeApplicationResult,
  type OptimizedViewExplanation,
  type OptimizedViewPlan,
  type PgoRecommendation,
  type PushdownPredicateIr,
  type PushdownPredicateOp,
  type PushdownRewrite,
  type RelCountRewrite,
  type RouteSsrPlan,
  type WideningCulprit,
} from "./optimizer.js";

export {
  OPTIMIZER_PROTOCOL_VERSION,
  buildCompiledPlanBundle,
  optimizeApplication,
  stripClientCompiledPlanBundle,
  type CompiledPlanBundle,
  type CompiledViewPlan,
  type FieldDemand,
  type FieldDemandConsumerKind,
  type FieldDemandInclude,
  type MergedCutClientRefinement,
  type MergedCutPlan,
  type OptimizationReport,
  type OptimizeApplicationOptions,
  type OptimizeApplicationResult,
  type OptimizedViewExplanation,
  type OptimizedViewPlan,
  type PgoRecommendation,
  type PushdownPredicateIr,
  type PushdownPredicateOp,
  type PushdownRewrite,
  type RelCountRewrite,
  type RouteSsrPlan,
  type WideningCulprit,
};

// ============================================================================
// Public Types & Constants
// ============================================================================

export const COMPILER_PROTOCOL_VERSION = 1 as const;

export interface SourceSpan {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export type ApplicationNodeKind =
  | "table"
  | "localTable"
  | "localSingleton"
  | "collection"
  | "db"
  | "fragment"
  | "view"
  | "derivedView"
  | "derivedValue"
  | "surface"
  | "route"
  | "router"
  | "action"
  | "form"
  | "filters"
  | "opaque";

export type ApplicationEdgeKind =
  | "reads"
  | "writes"
  | "joins"
  | "includes"
  | "route-owns"
  | "renders"
  | "prefetches"
  | "imports";

export type EdgeProvenance = "declared" | "inferred" | "observed";

export type DiagnosticCode =
  | "UIVM101"
  | "UIVM102"
  | "UIVM103"
  | "UIVM201"
  | "UIVM202"
  | "UIVM203"
  | "UIVM204"
  | "UIVM205"
  | "UIVM206"
  | "UIVM301"
  | "UIVM302";

export type DiagnosticSeverity = "off" | "info" | "warn" | "error";
export type EmittedDiagnosticSeverity = "info" | "warn" | "error";
export type DiagnosticConfidence = "proven" | "inferred" | "advisory";

export interface CompilerDiagnostic {
  readonly code: DiagnosticCode;
  readonly severity: EmittedDiagnosticSeverity;
  readonly confidence: DiagnosticConfidence;
  readonly message: string;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly sourceSpan: SourceSpan;
  readonly relatedSites?: readonly SourceSpan[];
  readonly suggestedAction: string;
  readonly suppressed?: boolean;
  readonly suppressionReason?: string;
}

export interface ModuleImportRef {
  readonly specifier: string;
  readonly resolvedModuleId?: string;
  readonly isTypeOnly: boolean;
  readonly isServerOnly: boolean;
  readonly bindings: readonly { readonly imported: string; readonly local: string }[];
  readonly sourceSpan: SourceSpan;
}

export interface ApplicationModule {
  readonly id: string;
  readonly filePath: string;
  readonly fingerprint: string;
  readonly role: "shared" | "client" | "server" | "unknown";
  readonly imports: readonly ModuleImportRef[];
  readonly exports: readonly string[];
  readonly serverOnlyImports: readonly string[];
}

export interface IncludeMetadata {
  readonly field: string;
  readonly fragment?: string;
  readonly targetTable?: string;
  readonly on?: string;
  readonly orderBy?: string;
  readonly limit?: number;
  readonly limitKind?: "none" | "static" | "dynamic";
  readonly hasDynamicLimit?: boolean;
  readonly dynamicLimitExpr?: string;
  readonly projectedFields?: readonly string[];
  readonly sourceSpan?: SourceSpan;
}

export interface JoinMetadata {
  readonly kind: "innerJoin" | "leftJoin";
  readonly table: string;
  readonly alias: string;
  readonly on?: string;
}

export interface FieldMetadata {
  readonly name: string;
  readonly type?: string;
  readonly nullable?: boolean;
  readonly primaryKey?: boolean;
  readonly enumValues?: readonly string[];
  readonly references?: string;
  readonly publish?: "read" | "write" | "create" | "patch" | "private" | "readonly";
  readonly private?: boolean;
  readonly readOnly?: boolean;
  readonly required?: boolean;
  readonly codec?: string;
}

export interface PublishMetadata {
  readonly read?: readonly string[];
  readonly write?: readonly string[];
  readonly create?: readonly string[];
  readonly patch?: readonly string[];
  readonly private?: readonly string[];
  readonly readOnly?: readonly string[];
}

export interface NodeMetadata {
  readonly limit?: number;
  readonly limitKind?: "none" | "static" | "dynamic";
  readonly hasDynamicLimit?: boolean;
  readonly dynamicLimitExpr?: string;
  readonly rootTable?: string;
  readonly orderBy?: readonly string[];
  readonly groupBy?: readonly string[];
  readonly aggregates?: readonly string[];
  readonly where?: readonly string[];
  readonly params?: Readonly<Record<string, string>>;
  readonly persist?: string;
  readonly broadcast?: boolean;
  readonly maxRows?: number;
  readonly ttlMs?: number | string;
  readonly includes?: readonly IncludeMetadata[];
  readonly tables?: readonly string[];
  readonly from?: string | readonly string[];
  readonly with?: readonly string[];
  readonly state?: readonly string[];
  readonly views?: readonly string[];
  readonly globalViews?: readonly string[];
  readonly writes?: readonly string[];
  readonly services?: readonly string[];
  readonly path?: string;
  readonly parentRouteId?: string;
  readonly children?: readonly string[];
  readonly surface?: string;
  readonly intentionalWarmups?: readonly string[];
  readonly publish?: PublishMetadata;
  readonly fields?: readonly FieldMetadata[];
  readonly selectedFields?: readonly string[];
  readonly selectExpressions?: Readonly<Record<string, string>>;
  readonly requiredContext?: readonly string[];
  readonly providedContext?: readonly string[];
  readonly enumOptions?: Readonly<Record<string, readonly string[]>>;
  readonly formTarget?: string;
  readonly formFields?: readonly string[];
  readonly filter?: boolean;
  readonly map?: boolean;
  readonly hasJoins?: boolean;
  readonly joins?: readonly string[];
  readonly joinDescriptors?: readonly JoinMetadata[];
  readonly extends?: string;
  readonly tableRef?: string;
  readonly sourceTable?: string;
  readonly key?: string;
  readonly versionColumn?: string;
  readonly hasAuthorize?: boolean;
  readonly hasScope?: boolean;
  readonly authorizeOpaque?: boolean;
  readonly scopeOpaque?: boolean;
  readonly authorizeFields?: readonly string[];
  readonly scopeFields?: readonly string[];
  readonly scopeKey?: string;
  readonly filterSource?: string;
  readonly mapSource?: string;
  readonly derivedRowFieldReads?: readonly string[];
  readonly derivedIncludeReads?: readonly FieldDemandInclude[];
  readonly derivedOpaqueReason?: string;
  readonly derivedMapAnalyzed?: boolean;
  readonly surfaceBodyAnalyzed?: boolean;
  readonly surfaceDemands?: readonly {
    readonly viewName: string;
    readonly columns: readonly string[] | "*";
    readonly includeFields?: readonly FieldDemandInclude[];
    readonly wideningReason?: string;
    readonly sourceSpan?: SourceSpan;
  }[];
  readonly codecs?: Readonly<Record<string, string>>;
  readonly wireProjection?: string;
  readonly opaqueReason?: string;
  readonly descriptor?: Readonly<Record<string, unknown>>;
  readonly fieldDependencies?: Readonly<{
    readonly result?: readonly string[];
    readonly membership?: readonly string[];
    readonly ordering?: readonly string[];
    readonly grouping?: readonly string[];
    readonly authorization?: readonly string[];
    readonly reconciliation?: readonly string[];
  }>;
}

export interface ApplicationNode {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: ApplicationNodeKind;
  readonly name: string;
  readonly exportName?: string;
  readonly moduleId: string;
  readonly sourceSpan: SourceSpan;
  readonly placement?: "server" | "client" | "hybrid" | "shared";
  readonly metadata: NodeMetadata;
}

export interface ApplicationEdge {
  readonly id: string;
  readonly kind: ApplicationEdgeKind;
  readonly from: string;
  readonly to: string;
  readonly provenance: EdgeProvenance;
  readonly label?: string;
  readonly sourceSpan?: SourceSpan;
}

export interface ApplicationGraph {
  readonly version: typeof COMPILER_PROTOCOL_VERSION;
  readonly entry: string;
  readonly rootDir: string;
  readonly fingerprint: string;
  readonly modules: readonly ApplicationModule[];
  readonly nodes: readonly ApplicationNode[];
  readonly edges: readonly ApplicationEdge[];
  readonly diagnostics: readonly CompilerDiagnostic[];
}

export interface InlineSuppression {
  readonly code: DiagnosticCode;
  readonly file?: string;
  readonly line?: number;
  readonly reason: string;
}

export interface AnalyzeApplicationOptions {
  readonly entry: string | readonly string[];
  readonly rootDir?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly tsconfig?: string;
  readonly diagnostics?: Partial<Record<DiagnosticCode, DiagnosticSeverity>>;
  readonly suppressions?: readonly InlineSuppression[];
  readonly descriptors?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly expectedFingerprints?: Readonly<Record<string, string>>;
}

export type ExecutionStageKind =
  | "server-predicate"
  | "server-join"
  | "server-aggregate"
  | "server-order-limit"
  | "server-include"
  | "client-join"
  | "client-filter"
  | "client-map"
  | "dom-list";

export interface ExecutionStage {
  readonly order: number;
  readonly stage: ExecutionStageKind;
  readonly placement: "server" | "client" | "dom";
  readonly detail: string;
  readonly fields?: readonly string[];
  readonly limit?: number;
  readonly orderBy?: readonly string[];
  readonly groupBy?: readonly string[];
  readonly aggregates?: readonly string[];
  readonly sourceView: string;
}

export interface ViewExplanation {
  readonly version: typeof COMPILER_PROTOCOL_VERSION;
  readonly viewId: string;
  readonly name: string;
  readonly kind: "view" | "derivedView" | "derivedValue";
  readonly fingerprint: string;
  readonly placement: "server" | "client" | "hybrid";
  readonly sourceSpan: SourceSpan;
  readonly stages: readonly ExecutionStage[];
  readonly tables: readonly string[];
  readonly parentViews: readonly string[];
  readonly parameterSources: readonly {
    readonly param: string;
    readonly type: string;
    readonly suppliedBy: readonly string[];
  }[];
  readonly localState: readonly string[];
  readonly projectedFields: readonly string[];
  readonly includes: readonly IncludeMetadata[];
  readonly consumers: readonly {
    readonly id: string;
    readonly name: string;
    readonly kind: ApplicationNodeKind;
    readonly sourceSpan: SourceSpan;
  }[];
  readonly diagnostics: readonly CompilerDiagnostic[];
}

export interface RouteExplanation {
  readonly version: typeof COMPILER_PROTOCOL_VERSION;
  readonly routeId: string;
  readonly fullPath: string;
  readonly sourceSpan: SourceSpan;
  readonly layoutChain: readonly {
    readonly routeId: string;
    readonly path: string;
    readonly surface?: string;
    readonly views: readonly string[];
  }[];
  readonly params: readonly string[];
  readonly directViews: readonly string[];
  readonly inheritedViews: readonly string[];
  readonly viewsOwned: readonly string[];
  readonly candidateUnusedViews: readonly string[];
  readonly chunks: readonly string[];
  readonly dependencies: readonly string[];
  readonly diagnostics: readonly CompilerDiagnostic[];
}

export interface PlacementShift {
  readonly nodeId: string;
  readonly name: string;
  readonly from: string;
  readonly to: string;
}

export interface ProjectionChange {
  readonly nodeId: string;
  readonly name: string;
  readonly addedFields: readonly string[];
  readonly removedFields: readonly string[];
  readonly addedIncludes: readonly string[];
  readonly removedIncludes: readonly string[];
}

export interface BreakingFingerprintChange {
  readonly nodeId: string;
  readonly kind: ApplicationNodeKind;
  readonly name: string;
  readonly beforeFingerprint: string;
  readonly afterFingerprint: string;
  readonly reasons: readonly string[];
}

export interface GraphDiff {
  readonly version: typeof COMPILER_PROTOCOL_VERSION;
  readonly beforeFingerprint: string;
  readonly afterFingerprint: string;
  readonly changed: boolean;
  readonly addedViews: readonly string[];
  readonly removedViews: readonly string[];
  readonly changedViews: readonly {
    readonly id: string;
    readonly name: string;
    readonly beforeFingerprint: string;
    readonly afterFingerprint: string;
    readonly changes: readonly string[];
  }[];
  readonly placementShifts: readonly PlacementShift[];
  readonly expandedProjections: readonly ProjectionChange[];
  readonly narrowedProjections: readonly ProjectionChange[];
  readonly newDiagnostics: readonly CompilerDiagnostic[];
  readonly resolvedDiagnostics: readonly CompilerDiagnostic[];
  readonly breakingChanges: readonly BreakingFingerprintChange[];
}

export type VirtualModuleName = "schema" | "forms" | "queries" | "routes" | "plans";

export interface CompiledVirtualModule {
  readonly virtualId: `virtual:uivm/${VirtualModuleName}`;
  readonly code: string;
  readonly dts: string;
  readonly fingerprint: string;
}

export interface CompileApplicationOptions {
  readonly target: "client" | "server";
  readonly optimize?: boolean | Omit<OptimizeApplicationOptions, "graph">;
}

export interface CompiledApplication {
  readonly version: typeof COMPILER_PROTOCOL_VERSION;
  readonly target: "client" | "server";
  readonly graphFingerprint: string;
  readonly fingerprint: string;
  readonly modules: Readonly<Record<VirtualModuleName, CompiledVirtualModule>>;
  readonly files: Readonly<Record<string, string>>;
  readonly optimization?: OptimizeApplicationResult;
}

export interface UivmCliOptions {
  readonly cwd?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly entry?: string | readonly string[];
  readonly diagnostics?: Partial<Record<DiagnosticCode, DiagnosticSeverity>>;
  readonly expectedFingerprints?: Readonly<Record<string, string>>;
}

export interface UivmCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

// ============================================================================
// Deterministic Hashing & Canonical Serialization
// ============================================================================

function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const v = record[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function shortHash(value: unknown): string {
  return sha256(typeof value === "string" ? value : canonicalJson(value)).slice(0, 16);
}

function uniqueSorted(items: Iterable<string>): string[] {
  return [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ============================================================================
// Server-Only & Browser-Only Classification
// ============================================================================

const SERVER_ONLY_EXACT = new Set([
  "@doeixd/uivm/server",
  "@doeixd/uivm/node",
  "@doeixd/uivm-planner/server",
  "node:sqlite",
  "better-sqlite3",
  "drizzle-orm",
  "node:fs",
  "node:fs/promises",
  "node:child_process",
  "node:net",
  "node:http",
  "node:https",
  "node:tls",
  "node:cluster",
  "node:worker_threads",
]);

const SERVER_ONLY_PREFIXES = [
  "drizzle-orm/",
  "@doeixd/uivm/server/",
  "@doeixd/uivm/node/",
  "@doeixd/uivm-planner/server/",
];

const BROWSER_ONLY_GLOBALS = new Set([
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
]);

function isServerOnlySpecifier(specifier: string): boolean {
  if (SERVER_ONLY_EXACT.has(specifier)) return true;
  return SERVER_ONLY_PREFIXES.some((prefix) => specifier.startsWith(prefix));
}

function classifyModuleRole(
  moduleId: string,
  imports: readonly ModuleImportRef[],
  source: string,
): "shared" | "client" | "server" | "unknown" {
  const lower = moduleId.toLowerCase();
  if (
    /(^|\/)(client|browser|pages|components|surfaces)(\/|$)/.test(lower) ||
    /\.(client|browser)\.[cm]?[jt]sx?$/.test(lower) ||
    /(^|\/)(client|browser|main|app)\.[cm]?[jt]sx?$/.test(lower)
  ) {
    return "client";
  }
  if (
    /(^|\/)(server|db)(\/|$)/.test(lower) ||
    /\.server\.[cm]?[jt]sx?$/.test(lower)
  ) {
    return "server";
  }
  if (/(^|\/)(shared)(\/|$)/.test(lower) || /uivm\.app\.[cm]?[jt]sx?$/.test(lower)) {
    return "shared";
  }
  if (imports.some((imp) => !imp.isTypeOnly && imp.isServerOnly)) {
    return "server";
  }
  if (
    imports.some(
      (imp) =>
        !imp.isTypeOnly &&
        (imp.specifier === "@doeixd/uivm/dom" ||
          imp.specifier === "@doeixd/uivm-dom" ||
          imp.specifier === "solid-js/web"),
    ) ||
    /\bdefineSurface\s*\(/.test(source)
  ) {
    return "client";
  }
  return "shared";
}

// ============================================================================
// Tokenizer & Lightweight Balanced TypeScript Expression Reader
// ============================================================================

type TokenKind = "ident" | "string" | "number" | "punct" | "template" | "regex";

interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly column: number;
}

interface ParsedSuppression {
  readonly code: DiagnosticCode;
  readonly reason: string;
  readonly file: string;
  readonly line: number;
  readonly targetLine: number;
}

interface ModuleSyntaxError {
  readonly reason: string;
  readonly sourceSpan: SourceSpan;
}

const REGEX_PRECEDING_TOKENS = new Set([
  "=",
  "(",
  "[",
  "{",
  ",",
  ":",
  ";",
  "!",
  "&",
  "|",
  "&&",
  "||",
  "??",
  "?",
  "=>",
  "return",
  "throw",
  "case",
  "typeof",
  "new",
  "in",
  "of",
  "yield",
  "await",
  "else",
  "do",
]);

const VALID_DIAGNOSTIC_CODES = new Set<DiagnosticCode>([
  "UIVM101",
  "UIVM102",
  "UIVM103",
  "UIVM201",
  "UIVM202",
  "UIVM203",
  "UIVM204",
  "UIVM205",
  "UIVM206",
  "UIVM301",
  "UIVM302",
]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36
  );
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    isIdentStart(ch) ||
    (c >= 48 && c <= 57)
  );
}

function tokenizeSource(
  source: string,
  file: string,
): {
  readonly tokens: Token[];
  readonly suppressions: ParsedSuppression[];
  readonly lineStarts: number[];
  readonly syntaxErrors: ModuleSyntaxError[];
} {
  const tokens: Token[] = [];
  const rawSuppressions: Array<{
    readonly code: DiagnosticCode;
    readonly reason: string;
    readonly file: string;
    readonly line: number;
    readonly inline: boolean;
    readonly explicitNextLine: boolean;
  }> = [];
  const lineStarts: number[] = [0];
  const syntaxErrors: ModuleSyntaxError[] = [];
  const isJsxFile = /\.[jt]sx$/i.test(file);

  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;

  const parseSuppressionComment = (text: string, commentLine: number, hasPriorCodeOnLine: boolean): void => {
    const match = text.match(/uivm-ignore(-next-line)?\s+(UIVM\d{3})\s*(?::\s*(.*))?$/i);
    if (!match) return;
    const explicitNextLine = Boolean(match[1]);
    const code = match[2]!.toUpperCase() as DiagnosticCode;
    if (!VALID_DIAGNOSTIC_CODES.has(code)) return;
    const reason = (match[3] ?? "").trim() || "suppressed";
    rawSuppressions.push({
      code,
      reason,
      file,
      line: commentLine,
      inline: hasPriorCodeOnLine && !explicitNextLine,
      explicitNextLine,
    });
  };

  while (i < len) {
    const ch = source[i]!;
    if (ch === "\n") {
      line++;
      i++;
      lineStart = i;
      lineStarts.push(i);
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      const start = i + 2;
      const commentLine = line;
      const hasPriorCode = tokens.length > 0 && tokens[tokens.length - 1]!.line === commentLine;
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      parseSuppressionComment(source.slice(start, i).trim(), commentLine, hasPriorCode);
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      const start = i + 2;
      const commentLine = line;
      const startCol = i - lineStart + 1;
      const hasPriorCode = tokens.length > 0 && tokens[tokens.length - 1]!.line === commentLine;
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          closed = true;
          break;
        }
        if (source[i] === "\n") {
          line++;
          lineStart = i + 1;
          lineStarts.push(lineStart);
        }
        i++;
      }
      if (!closed) {
        syntaxErrors.push({
          reason: "Unterminated block comment",
          sourceSpan: { file, line: commentLine, column: startCol },
        });
      }
      parseSuppressionComment(source.slice(start, i).trim(), commentLine, hasPriorCode);
      if (closed) i += 2;
      continue;
    }

    // Regex literal heuristic (when `/` follows an operator/keyword and closes on the same line)
    if (ch === "/" && source[i + 1] !== "/" && source[i + 1] !== "*") {
      const prev = tokens[tokens.length - 1];
      if (!prev || REGEX_PRECEDING_TOKENS.has(prev.value)) {
        let j = i + 1;
        let inClass = false;
        let foundEnd = -1;
        while (j < len) {
          const rc = source[j]!;
          if (rc === "\n" || rc === "\r") break;
          if (rc === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (rc === "[") {
            inClass = true;
          } else if (rc === "]" && inClass) {
            inClass = false;
          } else if (rc === "/" && !inClass) {
            foundEnd = j;
            break;
          }
          j++;
        }
        if (foundEnd !== -1) {
          const start = i;
          const startLine = line;
          const startCol = i - lineStart + 1;
          i = foundEnd + 1;
          while (i < len && /[a-z]/i.test(source[i]!)) i++;
          const raw = source.slice(start, i);
          tokens.push({
            kind: "regex",
            value: raw,
            raw,
            start,
            end: i,
            line: startLine,
            column: startCol,
          });
          continue;
        }
      }
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      const startLine = line;
      const startCol = i - lineStart + 1;
      i++;
      let val = "";
      let closed = false;
      while (i < len) {
        const sc = source[i]!;
        if (sc === quote) {
          closed = true;
          i++;
          break;
        }
        if (sc === "\\" && i + 1 < len) {
          const next = source[i + 1]!;
          if (next === "n") val += "\n";
          else if (next === "t") val += "\t";
          else if (next === "r") val += "\r";
          else val += next;
          if (next === "\n") {
            line++;
            lineStart = i + 2;
            lineStarts.push(lineStart);
          }
          i += 2;
          continue;
        }
        if (sc === "\n") {
          if (!isJsxFile) {
            // Unescaped newline terminates a malformed string literal cleanly without swallowing the rest of the file
            break;
          }
          line++;
          lineStart = i + 1;
          lineStarts.push(lineStart);
        }
        val += sc;
        i++;
      }
      if (!closed && !isJsxFile) {
        syntaxErrors.push({
          reason: `Unterminated string literal`,
          sourceSpan: { file, line: startLine, column: startCol },
        });
      }
      tokens.push({
        kind: "string",
        value: val,
        raw: source.slice(start, i),
        start,
        end: i,
        line: startLine,
        column: startCol,
      });
      continue;
    }

    // Template literals (skip nested ${...} cleanly)
    if (ch === "`") {
      const start = i;
      const startLine = line;
      const startCol = i - lineStart + 1;
      i++;
      let val = "";
      let depth = 0;
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < len) {
          val += source[i + 1]!;
          i += 2;
          continue;
        }
        if (c === "\n") {
          line++;
          lineStart = i + 1;
          lineStarts.push(lineStart);
          val += c;
          i++;
          continue;
        }
        if (c === "$" && source[i + 1] === "{") {
          depth++;
          val += "${";
          i += 2;
          continue;
        }
        if (c === "}" && depth > 0) {
          depth--;
          val += "}";
          i++;
          continue;
        }
        if (c === "`" && depth === 0) {
          closed = true;
          i++;
          break;
        }
        val += c;
        i++;
      }
      if (!closed) {
        syntaxErrors.push({
          reason: "Unterminated template literal",
          sourceSpan: { file, line: startLine, column: startCol },
        });
      }
      tokens.push({
        kind: "template",
        value: val,
        raw: source.slice(start, i),
        start,
        end: i,
        line: startLine,
        column: startCol,
      });
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      const start = i;
      const startLine = line;
      const startCol = i - lineStart + 1;
      while (i < len && /[0-9._eExXa-fA-F]/.test(source[i]!)) {
        i++;
      }
      const raw = source.slice(start, i);
      tokens.push({
        kind: "number",
        value: raw.replace(/_/g, ""),
        raw,
        start,
        end: i,
        line: startLine,
        column: startCol,
      });
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      const startCol = i - lineStart + 1;
      while (i < len && isIdentPart(source[i]!)) i++;
      const raw = source.slice(start, i);
      tokens.push({
        kind: "ident",
        value: raw,
        raw,
        start,
        end: i,
        line: startLine,
        column: startCol,
      });
      continue;
    }

    // Two/three-char punctuators
    const start = i;
    const startLine = line;
    const startCol = i - lineStart + 1;
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    if (three === "..." || three === "===" || three === "!==") {
      i += 3;
      tokens.push({ kind: "punct", value: three, raw: three, start, end: i, line: startLine, column: startCol });
      continue;
    }
    if (
      two === "=>" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "?."
    ) {
      i += 2;
      tokens.push({ kind: "punct", value: two, raw: two, start, end: i, line: startLine, column: startCol });
      continue;
    }

    i++;
    tokens.push({ kind: "punct", value: ch, raw: ch, start, end: i, line: startLine, column: startCol });
  }

  // Check balanced delimiters on non-JSX files to surface clean syntax-error diagnostics
  if (!isJsxFile && syntaxErrors.length === 0) {
    const stack: Array<{ readonly ch: string; readonly line: number; readonly column: number }> = [];
    const expectedClose: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
    for (const tok of tokens) {
      if (tok.kind !== "punct") continue;
      if (tok.value === "(" || tok.value === "{" || tok.value === "[") {
        stack.push({ ch: tok.value, line: tok.line, column: tok.column });
      } else if (tok.value === ")" || tok.value === "}" || tok.value === "]") {
        const top = stack[stack.length - 1];
        if (!top || expectedClose[top.ch] !== tok.value) {
          syntaxErrors.push({
            reason: `Unexpected closing delimiter "${tok.value}"`,
            sourceSpan: { file, line: tok.line, column: tok.column },
          });
          break;
        }
        stack.pop();
      }
    }
    if (syntaxErrors.length === 0 && stack.length > 0) {
      const unclosed = stack[stack.length - 1]!;
      syntaxErrors.push({
        reason: `Unclosed delimiter "${unclosed.ch}"`,
        sourceSpan: { file, line: unclosed.line, column: unclosed.column },
      });
    }
  }

  // Resolve tight targetLine for every inline/preceding suppression comment
  const suppressions: ParsedSuppression[] = rawSuppressions.map((s) => {
    if (s.inline) {
      return { code: s.code, reason: s.reason, file: s.file, line: s.line, targetLine: s.line };
    }
    // Find the first code token on a line strictly after the comment line
    const nextToken = tokens.find((t) => t.line > s.line);
    const targetLine = nextToken ? nextToken.line : s.line + 1;
    return { code: s.code, reason: s.reason, file: s.file, line: s.line, targetLine };
  });

  return { tokens, suppressions, lineStarts, syntaxErrors };
}

function offsetToSpan(file: string, lineStarts: readonly number[], offset: number): SourceSpan {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return {
    file,
    line: lineIdx + 1,
    column: offset - lineStarts[lineIdx]! + 1,
  };
}

/** Find matching closing delimiter index for `(`, `{`, `[`, or `<`. */
function findMatchingClose(tokens: readonly Token[], openIdx: number): number {
  const open = tokens[openIdx]?.value;
  const close =
    open === "(" ? ")" : open === "{" ? "}" : open === "[" ? "]" : open === "<" ? ">" : undefined;
  if (!close) return -1;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const v = tokens[i]!.value;
    if (v === open) depth++;
    else if (v === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split a token slice `[start, end)` by top-level commas. */
function splitTopLevelCommas(
  tokens: readonly Token[],
  start: number,
  end: number,
): Array<{ readonly start: number; readonly end: number }> {
  const parts: Array<{ readonly start: number; readonly end: number }> = [];
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let segStart = start;
  for (let i = start; i < end; i++) {
    const v = tokens[i]!.value;
    if (v === "(") paren++;
    else if (v === ")") paren = Math.max(0, paren - 1);
    else if (v === "{") brace++;
    else if (v === "}") brace = Math.max(0, brace - 1);
    else if (v === "[") bracket++;
    else if (v === "]") bracket = Math.max(0, bracket - 1);
    else if (v === "," && paren === 0 && brace === 0 && bracket === 0) {
      if (i > segStart) parts.push({ start: segStart, end: i });
      segStart = i + 1;
    }
  }
  if (end > segStart) parts.push({ start: segStart, end });
  return parts;
}

interface ParsedObjectProp {
  readonly key: string;
  readonly keyToken: Token;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly shorthand: boolean;
}

/** Parse top-level key/value slices from an object literal `{ ... }` at `braceOpenIdx`. */
function parseObjectLiteral(
  tokens: readonly Token[],
  braceOpenIdx: number,
  braceCloseIdx: number,
): ParsedObjectProp[] {
  const entries = splitTopLevelCommas(tokens, braceOpenIdx + 1, braceCloseIdx);
  const props: ParsedObjectProp[] = [];
  for (const entry of entries) {
    const first = tokens[entry.start];
    if (!first) continue;
    if (first.value === "...") continue;
    if (first.kind !== "ident" && first.kind !== "string" && first.kind !== "number") continue;

    // Method shorthand: `foo(a, b) { ... }`
    const second = tokens[entry.start + 1];
    if (second && second.value === "(") {
      props.push({
        key: first.value,
        keyToken: first,
        valueStart: entry.start + 1,
        valueEnd: entry.end,
        shorthand: false,
      });
      continue;
    }

    if (second && second.value === ":") {
      props.push({
        key: first.value,
        keyToken: first,
        valueStart: entry.start + 2,
        valueEnd: entry.end,
        shorthand: false,
      });
      continue;
    }

    // Shorthand property `{ projects }`
    if (entry.end === entry.start + 1 && first.kind === "ident") {
      props.push({
        key: first.value,
        keyToken: first,
        valueStart: entry.start,
        valueEnd: entry.end,
        shorthand: true,
      });
    }
  }
  return props;
}

/** Check if a call starts at `identIdx`, skipping optional TS generic `<...>` before `(`. */
function matchCallAt(
  tokens: readonly Token[],
  identIdx: number,
): { readonly openParen: number; readonly closeParen: number } | undefined {
  let cursor = identIdx + 1;
  if (tokens[cursor]?.value === "<") {
    // Try matching balanced `<...>` followed immediately by `(`
    let depth = 0;
    let j = cursor;
    while (j < tokens.length) {
      const v = tokens[j]!.value;
      if (v === "<") depth++;
      else if (v === ">") {
        depth--;
        if (depth === 0) {
          cursor = j + 1;
          break;
        }
      } else if (v === ";" || v === "{") {
        // Not a generic type argument list
        return undefined;
      }
      j++;
    }
  }
  if (tokens[cursor]?.value !== "(") return undefined;
  const closeParen = findMatchingClose(tokens, cursor);
  if (closeParen === -1) return undefined;
  return { openParen: cursor, closeParen };
}

function sliceRaw(source: string, tokens: readonly Token[], start: number, end: number): string {
  if (start >= end || start < 0 || end > tokens.length) return "";
  return source.slice(tokens[start]!.start, tokens[end - 1]!.end).trim();
}

function stripAsTypeSuffix(tokens: readonly Token[], start: number, end: number): number {
  let curEnd = end;
  // Strip trailing `as const` or `as Type` or `satisfies Type` at top level
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = start; i < curEnd; i++) {
    const v = tokens[i]!.value;
    if (v === "(") paren++;
    else if (v === ")") paren = Math.max(0, paren - 1);
    else if (v === "{") brace++;
    else if (v === "}") brace = Math.max(0, brace - 1);
    else if (v === "[") bracket++;
    else if (v === "]") bracket = Math.max(0, bracket - 1);
    else if (
      paren === 0 &&
      brace === 0 &&
      bracket === 0 &&
      tokens[i]!.kind === "ident" &&
      (v === "as" || v === "satisfies")
    ) {
      return i;
    }
  }
  return curEnd;
}

function readStringLiteral(tokens: readonly Token[], start: number, end: number): string | undefined {
  const effEnd = stripAsTypeSuffix(tokens, start, end);
  if (effEnd - start === 1 && tokens[start]?.kind === "string") {
    return tokens[start]!.value;
  }
  return undefined;
}

function readNumberLiteral(tokens: readonly Token[], start: number, end: number): number | undefined {
  const effEnd = stripAsTypeSuffix(tokens, start, end);
  if (effEnd - start === 1 && tokens[start]?.kind === "number") {
    const n = Number(tokens[start]!.value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function readBooleanLiteral(tokens: readonly Token[], start: number, end: number): boolean | undefined {
  const effEnd = stripAsTypeSuffix(tokens, start, end);
  if (effEnd - start === 1 && tokens[start]?.kind === "ident") {
    if (tokens[start]!.value === "true") return true;
    if (tokens[start]!.value === "false") return false;
  }
  return undefined;
}

function readIdent(tokens: readonly Token[], start: number, end: number): string | undefined {
  const effEnd = stripAsTypeSuffix(tokens, start, end);
  if (effEnd - start === 1 && tokens[start]?.kind === "ident") {
    return tokens[start]!.value;
  }
  return undefined;
}

// ============================================================================
// Virtual/Disk File Loader & Module Resolution
// ============================================================================

interface FileSystemAdapter {
  readonly rootDir: string;
  readonly isMemory: boolean;
  exists(filePath: string): boolean;
  read(filePath: string): string | undefined;
  toModuleId(filePath: string): string;
  resolveEntry(entry: string): string;
  resolveImport(fromFile: string, specifier: string): string | undefined;
}

function createFileSystemAdapter(options: AnalyzeApplicationOptions): FileSystemAdapter {
  if (options.files) {
    const normalizedMap = new Map<string, string>();
    for (const [rawKey, content] of Object.entries(options.files)) {
      const key = toPosixPath(rawKey).replace(/^\/+/, "");
      normalizedMap.set(key, content);
    }
    const rootDir = toPosixPath(options.rootDir ?? ".");

    const resolveCandidates = (base: string): string | undefined => {
      const clean = toPosixPath(base).replace(/^\/+/, "");
      const candidates: string[] = [];
      if (/\.[cm]?[jt]sx?$/.test(clean)) {
        const stem = clean.replace(/\.[cm]?[jt]sx?$/, "");
        // Prefer .ts/.tsx over .js when resolving TypeScript ESM `.js` specifiers
        candidates.push(
          `${stem}.ts`,
          `${stem}.tsx`,
          `${stem}.mts`,
          `${stem}.cts`,
          clean,
          `${stem}.js`,
          `${stem}.mjs`,
          `${stem}.cjs`,
        );
      } else {
        candidates.push(
          clean,
          `${clean}.ts`,
          `${clean}.tsx`,
          `${clean}.mts`,
          `${clean}.cts`,
          `${clean}.js`,
          `${clean}/index.ts`,
          `${clean}/index.tsx`,
          `${clean}/index.js`,
        );
      }
      for (const candidate of candidates) {
        if (normalizedMap.has(candidate)) return candidate;
      }
      return undefined;
    };

    return {
      rootDir,
      isMemory: true,
      exists: (filePath) => normalizedMap.has(toPosixPath(filePath).replace(/^\/+/, "")),
      read: (filePath) => normalizedMap.get(toPosixPath(filePath).replace(/^\/+/, "")),
      toModuleId: (filePath) => toPosixPath(filePath).replace(/^\/+/, ""),
      resolveEntry: (entry) => resolveCandidates(entry) ?? toPosixPath(entry).replace(/^\/+/, ""),
      resolveImport: (fromFile, specifier) => {
        const normSpec = specifier.replace(/\\/g, "/");
        if (!normSpec.startsWith(".") && !normSpec.startsWith("/")) return undefined;
        const fromDir = path.posix.dirname(toPosixPath(fromFile).replace(/^\/+/, ""));
        const joined = normSpec.startsWith("/")
          ? normSpec.replace(/^\/+/, "")
          : path.posix.normalize(path.posix.join(fromDir, normSpec));
        return resolveCandidates(joined);
      },
    };
  }

  const rootDirAbs = path.resolve(options.rootDir ?? process.cwd());
  const resolveCandidatesDisk = (absBase: string): string | undefined => {
    const candidates: string[] = [];
    if (/\.[cm]?[jt]sx?$/.test(absBase)) {
      const stem = absBase.replace(/\.[cm]?[jt]sx?$/, "");
      // Prefer .ts/.tsx over .js when resolving TypeScript ESM `.js` specifiers
      candidates.push(
        `${stem}.ts`,
        `${stem}.tsx`,
        `${stem}.mts`,
        `${stem}.cts`,
        absBase,
        `${stem}.js`,
        `${stem}.mjs`,
        `${stem}.cjs`,
      );
    } else {
      candidates.push(
        absBase,
        `${absBase}.ts`,
        `${absBase}.tsx`,
        `${absBase}.mts`,
        `${absBase}.cts`,
        `${absBase}.js`,
        path.join(absBase, "index.ts"),
        path.join(absBase, "index.tsx"),
        path.join(absBase, "index.js"),
      );
    }
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return path.resolve(candidate);
        }
      } catch {
        // ignore
      }
    }
    return undefined;
  };

  return {
    rootDir: toPosixPath(rootDirAbs),
    isMemory: false,
    exists: (filePath) => {
      try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    },
    read: (filePath) => {
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch {
        return undefined;
      }
    },
    toModuleId: (filePath) => {
      const rel = path.relative(rootDirAbs, path.resolve(filePath));
      return toPosixPath(rel);
    },
    resolveEntry: (entry) => {
      const abs = path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(rootDirAbs, entry);
      return resolveCandidatesDisk(abs) ?? abs;
    },
    resolveImport: (fromFile, specifier) => {
      const normSpec = specifier.replace(/\\/g, "/");
      if (!normSpec.startsWith(".") && !normSpec.startsWith("/")) return undefined;
      const base = normSpec.startsWith("/")
        ? path.resolve(rootDirAbs, normSpec.replace(/^\/+/, ""))
        : path.resolve(path.dirname(fromFile), normSpec);
      return resolveCandidatesDisk(base);
    },
  };
}

// ============================================================================
// Module-Level Static Extraction (Imports, Exports, Constants, Declarations)
// ============================================================================

interface ParsedModuleInfo {
  readonly id: string;
  readonly filePath: string;
  readonly source: string;
  readonly tokens: readonly Token[];
  readonly lineStarts: readonly number[];
  readonly suppressions: readonly ParsedSuppression[];
  readonly syntaxErrors: readonly ModuleSyntaxError[];
  readonly imports: readonly ModuleImportRef[];
  readonly exports: readonly string[];
  readonly role: "shared" | "client" | "server" | "unknown";
  readonly serverOnlyImports: readonly string[];
  /** Local const string-array definitions (e.g. `const priorities = ["low", "medium", "high"] as const`) */
  readonly constStringArrays: Map<string, readonly string[]>;
  /** Local Drizzle table schema declarations (e.g. `sqliteTable("issues", { ... })`) */
  readonly drizzleTables: Map<
    string,
    { readonly sqlName: string; readonly fields: readonly FieldMetadata[]; readonly sourceSpan: SourceSpan }
  >;
  /** Exported/top-level symbol bindings: localName -> { exported, startIdx, endIdx, declToken } */
  readonly declarations: Map<
    string,
    { readonly exported: boolean; readonly start: number; readonly end: number; readonly nameToken: Token }
  >;
  /** Import map: localName -> { specifier, resolvedModuleId, imported, isTypeOnly } */
  readonly importMap: Map<
    string,
    {
      readonly specifier: string;
      readonly resolvedModuleId?: string;
      readonly imported: string;
      readonly isTypeOnly: boolean;
    }
  >;
  /** Local re-export aliases: exportedName -> localName (e.g. `export { raw as publicName }`) */
  readonly localExportAliases: Map<string, string>;
  /** Re-exports from other modules: exportedName -> { specifier, resolvedModuleId, imported, isTypeOnly } */
  readonly reExportMap: Map<
    string,
    {
      readonly specifier: string;
      readonly resolvedModuleId?: string;
      readonly imported: string;
      readonly isTypeOnly: boolean;
    }
  >;
  /** Wildcard re-export target module IDs: `export * from "./tables.js"` */
  readonly starReExports: readonly string[];
}

function parseModuleImportsAndExports(
  tokens: readonly Token[],
  fileId: string,
  filePath: string,
  fsAdapter: FileSystemAdapter,
): {
  readonly imports: ModuleImportRef[];
  readonly exports: string[];
  readonly importMap: ParsedModuleInfo["importMap"];
  readonly localExportAliases: ParsedModuleInfo["localExportAliases"];
  readonly reExportMap: ParsedModuleInfo["reExportMap"];
  readonly starReExports: string[];
} {
  const imports: ModuleImportRef[] = [];
  const exportsSet = new Set<string>();
  const importMap: ParsedModuleInfo["importMap"] = new Map();
  const localExportAliases: ParsedModuleInfo["localExportAliases"] = new Map();
  const reExportMap: ParsedModuleInfo["reExportMap"] = new Map();
  const starReExports: string[] = [];

  let i = 0;
  let braceDepth = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.value === "{") {
      braceDepth++;
      i++;
      continue;
    }
    if (tok.value === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }
    if (braceDepth > 0) {
      i++;
      continue;
    }

    if (tok.kind === "ident" && tok.value === "import") {
      const span: SourceSpan = { file: fileId, line: tok.line, column: tok.column };
      let j = i + 1;
      // Side-effect import: `import "./foo.js"`
      if (tokens[j]?.kind === "string") {
        const spec = tokens[j]!.value;
        const resolved = fsAdapter.resolveImport(filePath, spec);
        imports.push({
          specifier: spec,
          resolvedModuleId: resolved ? fsAdapter.toModuleId(resolved) : undefined,
          isTypeOnly: false,
          isServerOnly: isServerOnlySpecifier(spec),
          bindings: [],
          sourceSpan: span,
        });
        i = j + 1;
        continue;
      }

      let isTypeOnly = false;
      if (tokens[j]?.kind === "ident" && tokens[j]!.value === "type") {
        isTypeOnly = true;
        j++;
      }

      const bindings: Array<{ readonly imported: string; readonly local: string; readonly typeOnly: boolean }> = [];
      let specifier: string | undefined;

      // Scan until `from "..."`
      while (j < tokens.length && tokens[j]!.value !== ";") {
        const cur = tokens[j]!;
        if (cur.kind === "ident" && cur.value === "from" && tokens[j + 1]?.kind === "string") {
          specifier = tokens[j + 1]!.value;
          j += 2;
          break;
        }
        if (cur.value === "{") {
          const close = findMatchingClose(tokens, j);
          if (close === -1) break;
          const items = splitTopLevelCommas(tokens, j + 1, close);
          for (const item of items) {
            let k = item.start;
            let itemTypeOnly = isTypeOnly;
            if (tokens[k]?.kind === "ident" && tokens[k]!.value === "type") {
              itemTypeOnly = true;
              k++;
            }
            const importedTok = tokens[k];
            if (!importedTok || importedTok.kind !== "ident") continue;
            let localName = importedTok.value;
            if (tokens[k + 1]?.value === "as" && tokens[k + 2]?.kind === "ident") {
              localName = tokens[k + 2]!.value;
            }
            bindings.push({ imported: importedTok.value, local: localName, typeOnly: itemTypeOnly });
          }
          j = close + 1;
          continue;
        }
        if (cur.value === "*" && tokens[j + 1]?.value === "as" && tokens[j + 2]?.kind === "ident") {
          bindings.push({ imported: "*", local: tokens[j + 2]!.value, typeOnly: isTypeOnly });
          j += 3;
          continue;
        }
        if (cur.kind === "ident" && cur.value !== "as") {
          bindings.push({ imported: "default", local: cur.value, typeOnly: isTypeOnly });
        }
        j++;
      }

      if (specifier !== undefined) {
        const allBindingsTypeOnly =
          isTypeOnly || (bindings.length > 0 && bindings.every((b) => b.typeOnly));
        const resolved = fsAdapter.resolveImport(filePath, specifier);
        const resolvedModuleId = resolved ? fsAdapter.toModuleId(resolved) : undefined;
        const valueBindings = bindings
          .filter((b) => !b.typeOnly)
          .map((b) => ({ imported: b.imported, local: b.local }));
        imports.push({
          specifier,
          resolvedModuleId,
          isTypeOnly: allBindingsTypeOnly,
          isServerOnly: isServerOnlySpecifier(specifier),
          bindings: bindings.map((b) => ({ imported: b.imported, local: b.local })),
          sourceSpan: span,
        });
        for (const b of bindings) {
          importMap.set(b.local, {
            specifier,
            resolvedModuleId,
            imported: b.imported,
            isTypeOnly: b.typeOnly,
          });
        }
        void valueBindings;
      }
      i = j;
      continue;
    }

    if (tok.kind === "ident" && tok.value === "export") {
      const span: SourceSpan = { file: fileId, line: tok.line, column: tok.column };
      let j = i + 1;
      let isTypeOnly = false;
      if (tokens[j]?.kind === "ident" && tokens[j]!.value === "type") {
        isTypeOnly = true;
        j++;
      }

      // `export * from "..."` or `export { a, b } from "..."`
      if (tokens[j]?.value === "*" || tokens[j]?.value === "{") {
        const exportedNames: Array<{
          readonly local: string;
          readonly exported: string;
          readonly typeOnly: boolean;
        }> = [];
        if (tokens[j]?.value === "*") {
          if (tokens[j + 1]?.value === "as" && tokens[j + 2]?.kind === "ident") {
            exportedNames.push({ local: "*", exported: tokens[j + 2]!.value, typeOnly: isTypeOnly });
            j += 3;
          } else {
            exportedNames.push({ local: "*", exported: "*", typeOnly: isTypeOnly });
            j++;
          }
        } else {
          const close = findMatchingClose(tokens, j);
          if (close !== -1) {
            const items = splitTopLevelCommas(tokens, j + 1, close);
            for (const item of items) {
              let k = item.start;
              let itemTypeOnly = isTypeOnly;
              if (tokens[k]?.value === "type") {
                itemTypeOnly = true;
                k++;
              }
              const localTok = tokens[k];
              if (!localTok || localTok.kind !== "ident") continue;
              let exportedName = localTok.value;
              if (tokens[k + 1]?.value === "as" && tokens[k + 2]?.kind === "ident") {
                exportedName = tokens[k + 2]!.value;
              }
              exportedNames.push({
                local: localTok.value,
                exported: exportedName,
                typeOnly: itemTypeOnly,
              });
            }
            j = close + 1;
          }
        }

        if (tokens[j]?.value === "from" && tokens[j + 1]?.kind === "string") {
          const specifier = tokens[j + 1]!.value;
          const resolved = fsAdapter.resolveImport(filePath, specifier);
          const resolvedModuleId = resolved ? fsAdapter.toModuleId(resolved) : undefined;
          const allBindingsTypeOnly =
            isTypeOnly || (exportedNames.length > 0 && exportedNames.every((e) => e.typeOnly));
          imports.push({
            specifier,
            resolvedModuleId,
            isTypeOnly: allBindingsTypeOnly,
            isServerOnly: isServerOnlySpecifier(specifier),
            bindings: exportedNames.map((e) => ({ imported: e.local, local: e.exported })),
            sourceSpan: span,
          });
          for (const e of exportedNames) {
            if (e.typeOnly) continue;
            if (e.exported === "*") {
              if (resolvedModuleId && !starReExports.includes(resolvedModuleId)) {
                starReExports.push(resolvedModuleId);
              }
            } else {
              exportsSet.add(e.exported);
              reExportMap.set(e.exported, {
                specifier,
                resolvedModuleId,
                imported: e.local,
                isTypeOnly: e.typeOnly,
              });
            }
          }
          i = j + 2;
          continue;
        } else {
          for (const e of exportedNames) {
            if (!e.typeOnly && e.exported !== "*") {
              exportsSet.add(e.exported);
              if (e.exported !== e.local) {
                localExportAliases.set(e.exported, e.local);
              }
            }
          }
          i = j;
          continue;
        }
      }

      if (tokens[j]?.kind === "ident" && tokens[j]!.value === "default") {
        exportsSet.add("default");
        i = j + 1;
        continue;
      }

      if (
        !isTypeOnly &&
        tokens[j]?.kind === "ident" &&
        (tokens[j]!.value === "const" ||
          tokens[j]!.value === "let" ||
          tokens[j]!.value === "var" ||
          tokens[j]!.value === "function" ||
          tokens[j]!.value === "class")
      ) {
        let nameIdx = j + 1;
        if (tokens[j]!.value === "function" && tokens[nameIdx]?.value === "*") nameIdx++;
        if (tokens[nameIdx]?.kind === "ident") {
          exportsSet.add(tokens[nameIdx]!.value);
        }
      }
    }

    i++;
  }

  return {
    imports,
    exports: uniqueSorted(exportsSet),
    importMap,
    localExportAliases,
    reExportMap,
    starReExports,
  };
}

function parseTopLevelDeclarations(
  tokens: readonly Token[],
): Map<string, { readonly exported: boolean; readonly start: number; readonly end: number; readonly nameToken: Token }> {
  const decls = new Map<
    string,
    { readonly exported: boolean; readonly start: number; readonly end: number; readonly nameToken: Token }
  >();
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      let exported = false;
      let cursor = i;
      if (tok.kind === "ident" && tok.value === "export") {
        exported = true;
        cursor++;
      }
      const kw = tokens[cursor];
      if (kw && kw.kind === "ident" && (kw.value === "const" || kw.value === "let" || kw.value === "var")) {
        const nameTok = tokens[cursor + 1];
        if (nameTok && nameTok.kind === "ident") {
          // Find `=` at depth 0 before `;`
          let eqIdx = cursor + 2;
          let td = 0;
          while (eqIdx < tokens.length) {
            const v = tokens[eqIdx]!.value;
            if (v === "(" || v === "{" || v === "[" || v === "<") td++;
            else if (v === ")" || v === "}" || v === "]" || v === ">") td = Math.max(0, td - 1);
            else if (v === "=" && td === 0) break;
            else if (v === ";" && td === 0) {
              eqIdx = -1;
              break;
            }
            eqIdx++;
          }
          if (eqIdx !== -1 && eqIdx < tokens.length) {
            // Find end of initializer statement
            let endIdx = eqIdx + 1;
            let p = 0;
            let b = 0;
            let br = 0;
            while (endIdx < tokens.length) {
              const cur = tokens[endIdx]!;
              const v = cur.value;
              if (v === "(") p++;
              else if (v === ")") p = Math.max(0, p - 1);
              else if (v === "{") b++;
              else if (v === "}") b = Math.max(0, b - 1);
              else if (v === "[") br++;
              else if (v === "]") br = Math.max(0, br - 1);
              else if (p === 0 && b === 0 && br === 0) {
                if (v === ";") break;
                // ASI boundary: next token on a new line starts a top-level declaration
                if (
                  endIdx > eqIdx + 1 &&
                  cur.line > tokens[endIdx - 1]!.line &&
                  cur.kind === "ident" &&
                  (v === "export" ||
                    v === "const" ||
                    v === "let" ||
                    v === "var" ||
                    v === "function" ||
                    v === "interface" ||
                    v === "type" ||
                    v === "import")
                ) {
                  break;
                }
              }
              endIdx++;
            }
            decls.set(nameTok.value, {
              exported,
              start: eqIdx + 1,
              end: endIdx,
              nameToken: nameTok,
            });
            i = endIdx + (tokens[endIdx]?.value === ";" ? 1 : 0);
            continue;
          }
        }
      }
    }

    if (tok.value === "{") braceDepth++;
    else if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (tok.value === "(") parenDepth++;
    else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (tok.value === "[") bracketDepth++;
    else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    i++;
  }

  return decls;
}

function extractStringArray(
  tokens: readonly Token[],
  start: number,
  end: number,
  resolveConstArray?: (name: string) => readonly string[] | undefined,
): string[] | undefined {
  const effEnd = stripAsTypeSuffix(tokens, start, end);
  if (effEnd - start === 1 && tokens[start]?.kind === "ident" && resolveConstArray) {
    const resolved = resolveConstArray(tokens[start]!.value);
    return resolved ? [...resolved] : undefined;
  }
  if (tokens[start]?.value !== "[") return undefined;
  const close = findMatchingClose(tokens, start);
  if (close === -1 || close >= effEnd) return undefined;
  const items = splitTopLevelCommas(tokens, start + 1, close);
  const out: string[] = [];
  for (const item of items) {
    if (tokens[item.start]?.value === "..." && tokens[item.start + 1]?.kind === "ident" && resolveConstArray) {
      const spread = resolveConstArray(tokens[item.start + 1]!.value);
      if (spread) out.push(...spread);
      continue;
    }
    const str = readStringLiteral(tokens, item.start, item.end);
    if (str !== undefined) out.push(str);
  }
  return out;
}

function extractDrizzleTable(
  tokens: readonly Token[],
  start: number,
  end: number,
  fileId: string,
  resolveConstArray: (name: string) => readonly string[] | undefined,
): { readonly sqlName: string; readonly fields: FieldMetadata[]; readonly sourceSpan: SourceSpan } | undefined {
  const fnTok = tokens[start];
  if (
    !fnTok ||
    fnTok.kind !== "ident" ||
    (fnTok.value !== "sqliteTable" && fnTok.value !== "pgTable" && fnTok.value !== "mysqlTable")
  ) {
    return undefined;
  }
  const call = matchCallAt(tokens, start);
  if (!call || call.closeParen >= end) return undefined;
  const args = splitTopLevelCommas(tokens, call.openParen + 1, call.closeParen);
  if (args.length < 2) return undefined;
  const sqlName = readStringLiteral(tokens, args[0]!.start, args[0]!.end);
  if (!sqlName) return undefined;
  if (tokens[args[1]!.start]?.value !== "{") return undefined;
  const objClose = findMatchingClose(tokens, args[1]!.start);
  if (objClose === -1) return undefined;
  const props = parseObjectLiteral(tokens, args[1]!.start, objClose);

  const fields: FieldMetadata[] = [];
  for (const prop of props) {
    const colTokens = tokens.slice(prop.valueStart, prop.valueEnd);
    const colType = colTokens[0]?.kind === "ident" ? colTokens[0]!.value : "unknown";
    let primaryKey = false;
    let nullable = true;
    let enumValues: string[] | undefined;
    let references: string | undefined;
    let modeType: string | undefined;

    for (let k = prop.valueStart; k < prop.valueEnd; k++) {
      const t = tokens[k]!;
      if (t.kind === "ident" && t.value === "primaryKey") {
        primaryKey = true;
        nullable = false;
      } else if (t.kind === "ident" && t.value === "notNull") {
        nullable = false;
      } else if (t.kind === "ident" && t.value === "references") {
        const refCall = matchCallAt(tokens, k);
        if (refCall) {
          // Look for `targetTable.col`
          for (let r = refCall.openParen + 1; r < refCall.closeParen - 2; r++) {
            if (
              tokens[r]?.kind === "ident" &&
              tokens[r + 1]?.value === "." &&
              tokens[r + 2]?.kind === "ident"
            ) {
              references = `${tokens[r]!.value}.${tokens[r + 2]!.value}`;
              break;
            }
          }
        }
      } else if (t.value === "{") {
        const c = findMatchingClose(tokens, k);
        if (c !== -1 && c < prop.valueEnd) {
          const opts = parseObjectLiteral(tokens, k, c);
          for (const opt of opts) {
            if (opt.key === "enum") {
              enumValues = extractStringArray(tokens, opt.valueStart, opt.valueEnd, resolveConstArray);
            } else if (opt.key === "mode") {
              modeType = readStringLiteral(tokens, opt.valueStart, opt.valueEnd);
            }
          }
          k = c;
        }
      }
    }

    const effectiveType =
      modeType === "boolean"
        ? "boolean"
        : modeType === "timestamp"
          ? "date"
          : modeType === "json"
            ? "json"
            : colType === "text" || colType === "varchar"
              ? "string"
              : colType === "integer" || colType === "real" || colType === "numeric"
                ? "number"
                : colType;

    fields.push({
      name: prop.key,
      type: effectiveType,
      nullable,
      primaryKey: primaryKey || undefined,
      enumValues,
      references,
    });
  }

  return {
    sqlName,
    fields,
    sourceSpan: { file: fileId, line: fnTok.line, column: fnTok.column },
  };
}

// ============================================================================
// Graph Loading & Multi-Module Analysis
// ============================================================================

interface MutableNode {
  id: string;
  kind: ApplicationNodeKind;
  name: string;
  exportName?: string;
  moduleId: string;
  sourceSpan: SourceSpan;
  placement?: "server" | "client" | "hybrid" | "shared";
  metadata: Record<string, any>;
}

interface InternalAnalysisState {
  readonly modules: Map<string, ParsedModuleInfo>;
  readonly nodes: MutableNode[];
  readonly nodesBySymbol: Map<string, MutableNode>; // `${moduleId}#${localName}` -> node
  readonly nodesById: Map<string, MutableNode>;
  readonly nodesByName: Map<string, MutableNode[]>;
  readonly edges: ApplicationEdge[];
  readonly diagnostics: CompilerDiagnostic[];
  /** Consumer observations extracted from surface/client modules */
  readonly consumerReads: Array<{
    readonly consumerModuleId: string;
    readonly consumerNodeId?: string;
    readonly viewAlias?: string;
    readonly viewSymbol?: string;
    readonly targetField: string;
    readonly subField?: string;
    readonly countOnly: boolean;
    readonly sourceSpan: SourceSpan;
  }>;
  /** Uncleaned mount/subscribe patterns detected */
  readonly uncleanedCalls: Array<{
    readonly callee: string;
    readonly moduleId: string;
    readonly sourceSpan: SourceSpan;
  }>;
  /** Hydration fingerprint checks found in source */
  readonly hydrateChecks: Array<{
    readonly targetView?: string;
    readonly expectedFingerprint: string;
    readonly sourceSpan: SourceSpan;
  }>;
  /** Browser-only global captures in shared modules */
  readonly browserGlobalCaptures: Array<{
    readonly globalName: string;
    readonly moduleId: string;
    readonly sourceSpan: SourceSpan;
  }>;
  /** Unresolved symbol references for UIVM101 */
  readonly unresolvedRefs: Array<{
    readonly ownerName: string;
    readonly ownerKind: ApplicationNodeKind;
    readonly refName: string;
    readonly refKind: "table" | "view" | "fragment";
    readonly sourceSpan: SourceSpan;
  }>;
  /** Missing projected fields in query/fragment for UIVM101 */
  readonly fieldChecks: Array<{
    readonly ownerName: string;
    readonly ownerNodeId: string;
    readonly tableSymbolKey?: string;
    readonly tableName?: string;
    readonly fieldName: string;
    readonly context: "fragment" | "select" | "where" | "orderBy" | "relation" | "consumer";
    readonly sourceSpan: SourceSpan;
    readonly relatedSpan?: SourceSpan;
  }>;
  /** Surface-to-route bindings discovered via `withSurfaces` */
  readonly routeSurfaceBindings: Map<string, { readonly surfaceKey: string; readonly sourceSpan: SourceSpan }>;
  /** Missing entry files that could not be read */
  readonly missingEntries: Array<{ readonly entry: string; readonly filePath: string }>;
}

function resolveConstArrayAcrossModules(
  mod: ParsedModuleInfo,
  name: string,
  allModules: Map<string, ParsedModuleInfo>,
  seen = new Set<string>(),
): readonly string[] | undefined {
  const key = `${mod.id}#${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);

  const local = mod.constStringArrays.get(name);
  if (local) return local;

  const aliasedLocal = mod.localExportAliases.get(name);
  if (aliasedLocal) {
    const found = resolveConstArrayAcrossModules(mod, aliasedLocal, allModules, seen);
    if (found) return found;
  }

  const imp = mod.importMap.get(name);
  if (imp?.resolvedModuleId) {
    const targetMod = allModules.get(imp.resolvedModuleId);
    if (targetMod) {
      const found = resolveConstArrayAcrossModules(targetMod, imp.imported, allModules, seen);
      if (found) return found;
    }
  }

  const reExp = mod.reExportMap.get(name);
  if (reExp?.resolvedModuleId) {
    const targetMod = allModules.get(reExp.resolvedModuleId);
    if (targetMod) {
      const found = resolveConstArrayAcrossModules(targetMod, reExp.imported, allModules, seen);
      if (found) return found;
    }
  }

  for (const starModId of mod.starReExports) {
    const starMod = allModules.get(starModId);
    if (!starMod) continue;
    const found = resolveConstArrayAcrossModules(starMod, name, allModules, seen);
    if (found) return found;
  }

  return undefined;
}

function resolveSymbolTarget(
  mod: ParsedModuleInfo,
  localName: string,
  allModules: Map<string, ParsedModuleInfo>,
  seen = new Set<string>(),
): { readonly moduleId: string; readonly name: string } | undefined {
  const visitKey = `${mod.id}#${localName}`;
  if (seen.has(visitKey)) return undefined;
  seen.add(visitKey);

  if (mod.declarations.has(localName) || mod.drizzleTables.has(localName)) {
    return { moduleId: mod.id, name: localName };
  }

  const aliasedLocal = mod.localExportAliases.get(localName);
  if (aliasedLocal) {
    const found = resolveSymbolTarget(mod, aliasedLocal, allModules, seen);
    if (found) return found;
  }

  const imp = mod.importMap.get(localName);
  if (imp?.resolvedModuleId) {
    const targetMod = allModules.get(imp.resolvedModuleId);
    if (targetMod) {
      const found = resolveSymbolTarget(targetMod, imp.imported, allModules, seen);
      if (found) return found;
    }
  }

  const reExp = mod.reExportMap.get(localName);
  if (reExp?.resolvedModuleId) {
    const targetMod = allModules.get(reExp.resolvedModuleId);
    if (targetMod) {
      const found = resolveSymbolTarget(targetMod, reExp.imported, allModules, seen);
      if (found) return found;
    }
  }

  for (const starModId of mod.starReExports) {
    const starMod = allModules.get(starModId);
    if (!starMod) continue;
    const found = resolveSymbolTarget(starMod, localName, allModules, seen);
    if (found) return found;
  }

  return undefined;
}

function resolveDrizzleTableAcrossModules(
  mod: ParsedModuleInfo,
  localName: string,
  allModules: Map<string, ParsedModuleInfo>,
): { readonly sqlName: string; readonly fields: readonly FieldMetadata[]; readonly sourceSpan: SourceSpan } | undefined {
  const target = resolveSymbolTarget(mod, localName, allModules);
  if (!target) return undefined;
  return allModules.get(target.moduleId)?.drizzleTables.get(target.name);
}

function makeNodeId(kind: ApplicationNodeKind, name: string, moduleId: string, exportName?: string): string {
  const safeName = name.trim();
  if (safeName) return `${kind}:${safeName}`;
  return `${kind}:${moduleId}#${exportName ?? "anonymous"}`;
}

function registerNode(
  state: InternalAnalysisState,
  node: MutableNode,
  localSymbol?: string,
): MutableNode {
  // Ensure uniqueness if collision occurs
  if (state.nodesById.has(node.id)) {
    const existing = state.nodesById.get(node.id)!;
    if (existing.moduleId === node.moduleId && existing.sourceSpan.line === node.sourceSpan.line) {
      return existing;
    }
    node.id = `${node.id}@${node.moduleId}:${node.sourceSpan.line}`;
  }
  state.nodes.push(node);
  state.nodesById.set(node.id, node);
  const byName = state.nodesByName.get(node.name) ?? [];
  byName.push(node);
  state.nodesByName.set(node.name, byName);
  if (localSymbol) {
    state.nodesBySymbol.set(`${node.moduleId}#${localSymbol}`, node);
  }
  return node;
}

function addEdge(
  state: InternalAnalysisState,
  kind: ApplicationEdgeKind,
  from: string,
  to: string,
  provenance: EdgeProvenance,
  label?: string,
  sourceSpan?: SourceSpan,
): void {
  const id = `${kind}:${from}->${to}${label ? `:${label}` : ""}`;
  if (state.edges.some((e) => e.id === id)) return;
  state.edges.push({ id, kind, from, to, provenance, label, sourceSpan });
}

// ============================================================================
// Query Chain & Fragment Extraction Helpers
// ============================================================================

interface ExtractedQueryInfo {
  readonly tables: string[];
  readonly rootTable?: string;
  readonly fromTablesInOrder: string[];
  readonly where: string[];
  readonly orderBy: string[];
  readonly groupBy: string[];
  readonly aggregates: string[];
  readonly limit?: number;
  readonly limitKind: "none" | "static" | "dynamic";
  readonly dynamicLimitExpr?: string;
  readonly selectedFields: string[];
  readonly selectExpressions: Record<string, string>;
  readonly fragmentRef?: string;
  readonly joins: string[];
  readonly joinDescriptors: JoinMetadata[];
  readonly includes: IncludeMetadata[];
  readonly aliasToTable: Map<string, string>;
  readonly fieldRefs: Array<{
    readonly alias: string;
    readonly field: string;
    readonly context: "select" | "where" | "orderBy" | "relation";
    readonly sourceSpan: SourceSpan;
  }>;
}

function isWordLikeEdgeChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  );
}

function normalizeTokensWithAliases(
  tokens: readonly Token[],
  start: number,
  end: number,
  aliasMap?: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];
  for (let k = start; k < end; k++) {
    const tok = tokens[k]!;
    let text: string;
    if (tok.kind === "string") {
      // Preserve exact string literal value verbatim (including internal spaces/escapes)
      text = JSON.stringify(tok.value);
    } else if (tok.kind === "template" || tok.kind === "regex") {
      // Preserve template/regex literal raw text verbatim
      text = tok.raw;
    } else if (tok.kind === "ident" && aliasMap?.has(tok.value)) {
      const prev = k > start ? tokens[k - 1] : undefined;
      const next = k + 1 < end ? tokens[k + 1] : undefined;
      const isMemberProp = prev?.value === "." || prev?.value === "?.";
      const isObjKey =
        next?.value === ":" &&
        (prev?.value === "{" || prev?.value === ",");
      text = !isMemberProp && !isObjKey ? aliasMap.get(tok.value)! : tok.value;
    } else {
      text = tok.value;
    }
    if (parts.length > 0 && text.length > 0) {
      const prevText = parts[parts.length - 1]!;
      const lastChar = prevText[prevText.length - 1]!;
      const firstChar = text[0]!;
      if (
        (isWordLikeEdgeChar(lastChar) && isWordLikeEdgeChar(firstChar)) ||
        (lastChar === "+" && firstChar === "+") ||
        (lastChar === "-" && firstChar === "-")
      ) {
        parts.push(" ");
      }
    }
    parts.push(text);
  }
  return parts.join("");
}

function normalizeJoinOnCallback(
  tokens: readonly Token[],
  cbStart: number,
  cbEnd: number,
): string {
  let arrowIdx = -1;
  let depth = 0;
  for (let k = cbStart; k < cbEnd; k++) {
    const v = tokens[k]!.value;
    if (v === "(" || v === "[" || v === "{") depth++;
    else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && v === "=>") {
      arrowIdx = k;
      break;
    }
  }
  if (arrowIdx === -1) {
    return normalizeTokensWithAliases(tokens, cbStart, cbEnd);
  }

  // Extract parameter bindings: destructured `{ alias: local }` -> `local => alias`,
  // or positional `(a, b)` -> `a => "$0", b => "$1"`.
  const aliasMap = new Map<string, string>();
  let pStart = cbStart;
  let pEnd = arrowIdx;
  if (tokens[pStart]?.value === "(" && findMatchingClose(tokens, pStart) === pEnd - 1) {
    pStart++;
    pEnd--;
  }
  const paramSlices = splitTopLevelCommas(tokens, pStart, pEnd);
  if (paramSlices.length === 1 && tokens[paramSlices[0]!.start]?.value === "{") {
    const close = findMatchingClose(tokens, paramSlices[0]!.start);
    if (close !== -1 && close < paramSlices[0]!.end) {
      const props = parseObjectLiteral(tokens, paramSlices[0]!.start, close);
      for (const prop of props) {
        const localIdent = prop.shorthand
          ? prop.key
          : readIdent(tokens, prop.valueStart, prop.valueEnd) ?? prop.key;
        aliasMap.set(localIdent, prop.key);
      }
    }
  } else {
    paramSlices.forEach((ps, idx) => {
      const localIdent = readIdent(tokens, ps.start, ps.end);
      if (localIdent && localIdent !== "params" && localIdent !== "$params") {
        aliasMap.set(localIdent, `$${idx}`);
      }
    });
  }

  return normalizeTokensWithAliases(tokens, arrowIdx + 1, cbEnd, aliasMap);
}

function extractQueryMetadata(
  mod: ParsedModuleInfo,
  start: number,
  end: number,
): ExtractedQueryInfo {
  const tokens = mod.tokens;
  const tables = new Set<string>();
  const fromTablesInOrder: string[] = [];
  let rootTable: string | undefined;
  const where: string[] = [];
  const orderBy: string[] = [];
  const groupBy: string[] = [];
  const aggregates = new Set<string>();
  const selectedFields = new Set<string>();
  const selectExpressions: Record<string, string> = {};
  const joins: string[] = [];
  const joinDescriptors: JoinMetadata[] = [];
  const includes: IncludeMetadata[] = [];
  const aliasToTable = new Map<string, string>();
  const fieldRefs: ExtractedQueryInfo["fieldRefs"] = [];
  let limit: number | undefined;
  let limitKind: "none" | "static" | "dynamic" = "none";
  let dynamicLimitExpr: string | undefined;
  let fragmentRef: string | undefined;

  const AGG_FNS = new Set(["count", "sum", "avg", "min", "max"]);

  // Extract parameter destructuring aliases inside callbacks, e.g. `({ issues: i }) => ...` or `({ issue, pin }) => ...`
  const collectAliasesFromCallback = (cbStart: number, cbEnd: number, localAliases: Map<string, string>): void => {
    for (let k = cbStart; k < cbEnd; k++) {
      if (tokens[k]?.value === "=>") {
        // Scan parameter region before `=>`
        for (let p = cbStart; p < k; p++) {
          if (tokens[p]?.value === "{") {
            const close = findMatchingClose(tokens, p);
            if (close !== -1 && close < k) {
              const props = parseObjectLiteral(tokens, p, close);
              for (const prop of props) {
                const tableAlias = aliasToTable.get(prop.key) ?? prop.key;
                const localIdent = prop.shorthand
                  ? prop.key
                  : readIdent(tokens, prop.valueStart, prop.valueEnd) ?? prop.key;
                localAliases.set(localIdent, tableAlias);
              }
            }
          }
        }
        break;
      }
    }
  };

  const scanFieldAccesses = (
    segStart: number,
    segEnd: number,
    context: "select" | "where" | "orderBy" | "relation",
    localAliases: Map<string, string>,
  ): void => {
    for (let k = segStart; k < segEnd - 2; k++) {
      const obj = tokens[k]!;
      if (
        obj.kind === "ident" &&
        tokens[k + 1]?.value === "." &&
        tokens[k + 2]?.kind === "ident"
      ) {
        const mapped = localAliases.get(obj.value);
        if (mapped) {
          const field = tokens[k + 2]!.value;
          fieldRefs.push({
            alias: mapped,
            field,
            context,
            sourceSpan: { file: mod.id, line: tokens[k + 2]!.line, column: tokens[k + 2]!.column },
          });
        }
      }
    }
  };

  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;

    // Detect aggregate calls: count(...), sum(...), avg(...), min(...), max(...)
    if (tok.kind === "ident" && AGG_FNS.has(tok.value) && tokens[i + 1]?.value === "(") {
      const close = findMatchingClose(tokens, i + 1);
      if (close !== -1 && close < end) {
        aggregates.add(sliceRaw(mod.source, tokens, i, close + 1));
      }
    }

    // Detect `SomeFragment.select(q, alias, t)`
    if (
      tok.kind === "ident" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2]!.value === "select" &&
      tokens[i + 3]?.value === "(" &&
      tok.value !== "q"
    ) {
      fragmentRef = tok.value;
    }

    // Detect `include(...)` or `includeFragment(...)` inside query
    if (
      tok.kind === "ident" &&
      (tok.value === "include" || tok.value === "includeFragment") &&
      tokens[i + 1]?.value === "("
    ) {
      const close = findMatchingClose(tokens, i + 1);
      if (close !== -1 && close < end) {
        const incArgs = splitTopLevelCommas(tokens, i + 2, close);
        const incField =
          (i >= 2 && tokens[i - 1]?.value === ":" && tokens[i - 2]?.kind === "ident")
            ? tokens[i - 2]!.value
            : "included";
        let incFrag: string | undefined;
        let incLimit: number | undefined;
        let incLimitKind: "none" | "static" | "dynamic" = "none";
        let incDynamicLimitExpr: string | undefined;
        let incOrderBy: string | undefined;
        let incOn: string | undefined;

        if (tok.value === "includeFragment" && incArgs[0]) {
          incFrag = readIdent(tokens, incArgs[0].start, incArgs[0].end);
        }
        const optArg = tok.value === "includeFragment" ? incArgs[1] : incArgs[0];
        if (optArg && tokens[optArg.start]?.value === "{") {
          const optClose = findMatchingClose(tokens, optArg.start);
          if (optClose !== -1) {
            const props = parseObjectLiteral(tokens, optArg.start, optClose);
            for (const p of props) {
              if (p.key === "limit") {
                const n = readNumberLiteral(tokens, p.valueStart, p.valueEnd);
                if (n !== undefined) {
                  incLimit = n;
                  incLimitKind = "static";
                  incDynamicLimitExpr = undefined;
                } else {
                  incLimit = undefined;
                  incLimitKind = "dynamic";
                  incDynamicLimitExpr = normalizeTokensWithAliases(tokens, p.valueStart, p.valueEnd);
                }
              }
              else if (p.key === "orderBy") incOrderBy = sliceRaw(mod.source, tokens, p.valueStart, p.valueEnd);
              else if (p.key === "on") incOn = sliceRaw(mod.source, tokens, p.valueStart, p.valueEnd);
            }
          }
        }
        // Check chained `.limit(N)` inside include callback
        for (let m = i + 2; m < close; m++) {
          if (tokens[m]?.value === "." && tokens[m + 1]?.value === "limit" && tokens[m + 2]?.value === "(") {
            const lc = findMatchingClose(tokens, m + 2);
            if (lc !== -1) {
              const n = readNumberLiteral(tokens, m + 3, lc);
              if (n !== undefined) {
                incLimit = n;
                incLimitKind = "static";
                incDynamicLimitExpr = undefined;
              } else if (lc > m + 3) {
                incLimit = undefined;
                incLimitKind = "dynamic";
                incDynamicLimitExpr = normalizeTokensWithAliases(tokens, m + 3, lc);
              }
            }
          }
        }
        includes.push({
          field: incField,
          fragment: incFrag,
          on: incOn,
          orderBy: incOrderBy,
          limit: incLimit,
          ...(incLimitKind === "dynamic"
            ? {
                limitKind: "dynamic" as const,
                hasDynamicLimit: true,
                dynamicLimitExpr: incDynamicLimitExpr,
              }
            : {}),
          sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
        });
      }
    }

    // Method chains: `.from(...)`, `.where(...)`, `.orderBy(...)`, `.groupBy(...)`, `.limit(...)`, `.select(...)`, `.innerJoin(...)`, `.leftJoin(...)`
    if (tok.value === "." && tokens[i + 1]?.kind === "ident") {
      const method = tokens[i + 1]!.value;
      const call = matchCallAt(tokens, i + 1);
      if (!call || call.closeParen >= end) continue;
      const args = splitTopLevelCommas(tokens, call.openParen + 1, call.closeParen);

      if (method === "from" && args[0] && tokens[args[0].start]?.value === "{") {
        const objClose = findMatchingClose(tokens, args[0].start);
        if (objClose !== -1) {
          const props = parseObjectLiteral(tokens, args[0].start, objClose);
          for (const prop of props) {
            // `{ issues: t.issues }`
            const raw = sliceRaw(mod.source, tokens, prop.valueStart, prop.valueEnd);
            const tableName = raw.includes(".") ? raw.split(".").pop()!.trim() : raw;
            if (tableName) {
              tables.add(tableName);
              if (!rootTable) rootTable = tableName;
              if (!fromTablesInOrder.includes(tableName)) fromTablesInOrder.push(tableName);
              aliasToTable.set(prop.key, tableName);
            }
          }
        }
      } else if ((method === "innerJoin" || method === "leftJoin") && args[0]) {
        const joinedEntries: Array<{ readonly alias: string; readonly table: string }> = [];
        if (tokens[args[0].start]?.value === "{") {
          const objClose = findMatchingClose(tokens, args[0].start);
          if (objClose !== -1) {
            const props = parseObjectLiteral(tokens, args[0].start, objClose);
            for (const prop of props) {
              const raw = sliceRaw(mod.source, tokens, prop.valueStart, prop.valueEnd);
              const tableName = raw.includes(".") ? raw.split(".").pop()!.trim() : raw;
              if (tableName) {
                tables.add(tableName);
                aliasToTable.set(prop.key, tableName);
                joinedEntries.push({ alias: prop.key, table: tableName });
              }
            }
          }
        }
        let canonicalOn: string | undefined;
        if (args[1]) {
          canonicalOn = normalizeJoinOnCallback(tokens, args[1].start, args[1].end);
          const localAliases = new Map<string, string>();
          collectAliasesFromCallback(args[1].start, args[1].end, localAliases);
          scanFieldAccesses(args[1].start, args[1].end, "relation", localAliases);
        }
        for (const je of joinedEntries) {
          joinDescriptors.push({
            kind: method,
            table: je.table,
            alias: je.alias,
            ...(canonicalOn ? { on: canonicalOn } : {}),
          });
          const joinSig = `${method}:${je.table}:${je.alias}${canonicalOn ? `:${canonicalOn}` : ""}`;
          joins.push(joinSig);
        }
      } else if (method === "where" && args[0]) {
        where.push(sliceRaw(mod.source, tokens, args[0].start, args[0].end));
        const localAliases = new Map<string, string>();
        collectAliasesFromCallback(args[0].start, args[0].end, localAliases);
        scanFieldAccesses(args[0].start, args[0].end, "where", localAliases);
      } else if (method === "orderBy" && args[0]) {
        const orderEnd = args.length > 1 ? call.closeParen : args[0].end;
        orderBy.push(sliceRaw(mod.source, tokens, args[0].start, orderEnd));
        const localAliases = new Map<string, string>();
        collectAliasesFromCallback(args[0].start, args[0].end, localAliases);
        scanFieldAccesses(args[0].start, args[0].end, "orderBy", localAliases);
      } else if (method === "groupBy" && args[0]) {
        groupBy.push(sliceRaw(mod.source, tokens, args[0].start, args[0].end));
      } else if (method === "limit" && args[0]) {
        const n = readNumberLiteral(tokens, args[0].start, args[0].end);
        if (n !== undefined) {
          limit = n;
          limitKind = "static";
          dynamicLimitExpr = undefined;
        } else {
          limit = undefined;
          limitKind = "dynamic";
          dynamicLimitExpr = normalizeTokensWithAliases(tokens, args[0].start, args[0].end);
        }
      } else if (method === "select" && args[0]) {
        const localAliases = new Map<string, string>();
        collectAliasesFromCallback(args[0].start, args[0].end, localAliases);
        // Find arrow body `{ ... }` or `({ ... })`
        let arrowIdx = -1;
        for (let k = args[0].start; k < args[0].end; k++) {
          if (tokens[k]?.value === "=>") {
            arrowIdx = k;
            break;
          }
        }
        if (arrowIdx !== -1) {
          let bodyStart = arrowIdx + 1;
          if (tokens[bodyStart]?.value === "(" && tokens[bodyStart + 1]?.value === "{") {
            bodyStart++;
          }
          if (tokens[bodyStart]?.value === "{") {
            const objClose = findMatchingClose(tokens, bodyStart);
            if (objClose !== -1 && objClose <= args[0].end) {
              const props = parseObjectLiteral(tokens, bodyStart, objClose);
              for (const prop of props) {
                selectedFields.add(prop.key);
                selectExpressions[prop.key] = normalizeTokensWithAliases(
                  tokens,
                  prop.valueStart,
                  prop.valueEnd,
                  localAliases,
                );
                scanFieldAccesses(prop.valueStart, prop.valueEnd, "select", localAliases);
              }
            }
          } else {
            selectExpressions["*"] = normalizeTokensWithAliases(
              tokens,
              arrowIdx + 1,
              args[0].end,
              localAliases,
            );
            scanFieldAccesses(arrowIdx + 1, args[0].end, "select", localAliases);
          }
        }
      }
    }
  }

  return {
    tables: uniqueSorted(tables),
    rootTable,
    fromTablesInOrder,
    where,
    orderBy,
    groupBy,
    aggregates: uniqueSorted(aggregates),
    limit,
    limitKind,
    dynamicLimitExpr,
    selectedFields: uniqueSorted(selectedFields),
    selectExpressions,
    fragmentRef,
    joins,
    joinDescriptors,
    includes,
    aliasToTable,
    fieldRefs,
  };
}

// ============================================================================
// Route Extraction (Recursive for nested children)
// ============================================================================

function extractRoutesInSlice(
  state: InternalAnalysisState,
  mod: ParsedModuleInfo,
  start: number,
  end: number,
  parentRouteId?: string,
): string[] {
  const tokens = mod.tokens;
  const routeIds: string[] = [];

  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;
    if (tok.kind === "ident" && tok.value === "defineRoute") {
      const call = matchCallAt(tokens, i);
      if (!call || call.closeParen >= end) continue;
      const args = splitTopLevelCommas(tokens, call.openParen + 1, call.closeParen);
      if (args[0] && tokens[args[0].start]?.value === "{") {
        const objClose = findMatchingClose(tokens, args[0].start);
        if (objClose !== -1) {
          const props = parseObjectLiteral(tokens, args[0].start, objClose);
          let routeId = "";
          let routePath = "";
          const views: string[] = [];
          const warmups: string[] = [];
          let surfaceRef: string | undefined;
          let childRange: { start: number; end: number } | undefined;

          for (const prop of props) {
            if (prop.key === "id") {
              routeId = readStringLiteral(tokens, prop.valueStart, prop.valueEnd) ?? "";
            } else if (prop.key === "path") {
              routePath = readStringLiteral(tokens, prop.valueStart, prop.valueEnd) ?? "";
            } else if (prop.key === "surface") {
              surfaceRef = readIdent(tokens, prop.valueStart, prop.valueEnd);
            } else if (prop.key === "views" && tokens[prop.valueStart]?.value === "[") {
              const arrClose = findMatchingClose(tokens, prop.valueStart);
              if (arrClose !== -1) {
                for (const item of splitTopLevelCommas(tokens, prop.valueStart + 1, arrClose)) {
                  const id = readIdent(tokens, item.start, item.end);
                  if (id) views.push(id);
                }
              }
            } else if (
              (prop.key === "intentionalWarmups" || prop.key === "prefetch" || prop.key === "preload") &&
              tokens[prop.valueStart]?.value === "["
            ) {
              const arrClose = findMatchingClose(tokens, prop.valueStart);
              if (arrClose !== -1) {
                for (const item of splitTopLevelCommas(tokens, prop.valueStart + 1, arrClose)) {
                  const id = readIdent(tokens, item.start, item.end) ?? readStringLiteral(tokens, item.start, item.end);
                  if (id) warmups.push(id);
                }
              }
            } else if (prop.key === "children") {
              childRange = { start: prop.valueStart, end: prop.valueEnd };
            }
          }

          if (routeId) {
            const childIds = childRange
              ? extractRoutesInSlice(state, mod, childRange.start, childRange.end, routeId)
              : [];

            registerNode(state, {
              id: makeNodeId("route", routeId, mod.id),
              kind: "route",
              name: routeId,
              moduleId: mod.id,
              sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
              placement: "shared",
              metadata: {
                path: routePath,
                parentRouteId,
                children: childIds.length > 0 ? childIds : undefined,
                views: views.length > 0 ? views : undefined,
                surface: surfaceRef,
                intentionalWarmups: warmups.length > 0 ? warmups : undefined,
                _viewRefs: views.map((v) => ({
                  local: v,
                  moduleId: mod.id,
                  span: { file: mod.id, line: tok.line, column: tok.column },
                })),
                _surfaceRef: surfaceRef ? { local: surfaceRef, moduleId: mod.id } : undefined,
              },
            });
            routeIds.push(routeId);
          }
        }
      }
      i = call.closeParen;
    }
  }

  return routeIds;
}

// ============================================================================
// Declaration Classifier for Each Module
// ============================================================================

function extractFieldsSpec(
  mod: ParsedModuleInfo,
  start: number,
  end: number,
  allModules: Map<string, ParsedModuleInfo>,
): FieldMetadata[] {
  const tokens = mod.tokens;
  if (tokens[start]?.value !== "{") return [];
  const close = findMatchingClose(tokens, start);
  if (close === -1 || close >= end) return [];
  const props = parseObjectLiteral(tokens, start, close);
  const fields: FieldMetadata[] = [];

  for (const prop of props) {
    let type = "string";
    let nullable: boolean | undefined;
    let primaryKey: boolean | undefined;
    let isPrivate: boolean | undefined;
    let readOnly: boolean | undefined;
    let required: boolean | undefined;
    let codec: string | undefined;
    let enumValues: string[] | undefined;
    let publish: FieldMetadata["publish"];

    if (tokens[prop.valueStart]?.value === "{") {
      const c = findMatchingClose(tokens, prop.valueStart);
      if (c !== -1) {
        const sub = parseObjectLiteral(tokens, prop.valueStart, c);
        for (const sp of sub) {
          if (sp.key === "type") type = readStringLiteral(tokens, sp.valueStart, sp.valueEnd) ?? type;
          else if (sp.key === "nullable") nullable = readBooleanLiteral(tokens, sp.valueStart, sp.valueEnd);
          else if (sp.key === "primaryKey") primaryKey = readBooleanLiteral(tokens, sp.valueStart, sp.valueEnd);
          else if (sp.key === "private") isPrivate = readBooleanLiteral(tokens, sp.valueStart, sp.valueEnd);
          else if (sp.key === "readOnly" || sp.key === "readonly")
            readOnly = readBooleanLiteral(tokens, sp.valueStart, sp.valueEnd);
          else if (sp.key === "required") required = readBooleanLiteral(tokens, sp.valueStart, sp.valueEnd);
          else if (sp.key === "codec") codec = readStringLiteral(tokens, sp.valueStart, sp.valueEnd);
          else if (sp.key === "publish") {
            const p = readStringLiteral(tokens, sp.valueStart, sp.valueEnd);
            if (p === "read" || p === "write" || p === "create" || p === "patch" || p === "private" || p === "readonly") {
              publish = p;
              if (p === "private") isPrivate = true;
              if (p === "readonly") readOnly = true;
            }
          } else if (sp.key === "enum" || sp.key === "values") {
            enumValues = extractStringArray(tokens, sp.valueStart, sp.valueEnd, (n) =>
              resolveConstArrayAcrossModules(mod, n, allModules),
            );
          }
        }
      }
    } else {
      const lit = readStringLiteral(tokens, prop.valueStart, prop.valueEnd);
      if (lit) type = lit;
    }

    fields.push({
      name: prop.key,
      type,
      nullable,
      primaryKey,
      enumValues,
      publish,
      private: isPrivate,
      readOnly,
      required,
      codec,
    });
  }

  return fields;
}

function extractPublishSpec(
  mod: ParsedModuleInfo,
  start: number,
  end: number,
  allModules: Map<string, ParsedModuleInfo>,
): PublishMetadata | undefined {
  const tokens = mod.tokens;
  if (tokens[start]?.value !== "{") return undefined;
  const close = findMatchingClose(tokens, start);
  if (close === -1 || close >= end) return undefined;
  const props = parseObjectLiteral(tokens, start, close);
  const res: Record<string, readonly string[] | undefined> = {};
  const resolveArr = (n: string) => resolveConstArrayAcrossModules(mod, n, allModules);
  for (const p of props) {
    if (
      p.key === "read" ||
      p.key === "write" ||
      p.key === "create" ||
      p.key === "patch" ||
      p.key === "private" ||
      p.key === "readOnly"
    ) {
      res[p.key] = extractStringArray(tokens, p.valueStart, p.valueEnd, resolveArr);
    }
  }
  return Object.keys(res).length > 0 ? (res as PublishMetadata) : undefined;
}

function extractModuleDeclarations(
  state: InternalAnalysisState,
  mod: ParsedModuleInfo,
  options: AnalyzeApplicationOptions,
): void {
  const tokens = mod.tokens;
  const resolveArr = (n: string) => resolveConstArrayAcrossModules(mod, n, state.modules);

  for (const [localName, decl] of mod.declarations.entries()) {
    const start = decl.start;
    const end = decl.end;
    const first = tokens[start];
    if (!first) continue;
    const span: SourceSpan = { file: mod.id, line: decl.nameToken.line, column: decl.nameToken.column };

    // Handle `pulseRoutes = [ defineRoute(...), ... ] as const`
    if (first.value === "[") {
      extractRoutesInSlice(state, mod, start, end);
      continue;
    }

    // Handle `BaseFragment.extend({ ... })` or `routerDef.withSurfaces({ ... })`
    if (
      first.kind === "ident" &&
      tokens[start + 1]?.value === "." &&
      tokens[start + 2]?.kind === "ident"
    ) {
      const baseIdent = first.value;
      const method = tokens[start + 2]!.value;
      const call = matchCallAt(tokens, start + 2);

      if (method === "extend" && call) {
        const args = splitTopLevelCommas(tokens, call.openParen + 1, call.closeParen);
        const selectedFields: string[] = [];
        const includes: IncludeMetadata[] = [];
        if (args[0] && tokens[args[0].start]?.value === "{") {
          const objClose = findMatchingClose(tokens, args[0].start);
          if (objClose !== -1) {
            const props = parseObjectLiteral(tokens, args[0].start, objClose);
            for (const p of props) {
              const vFirst = tokens[p.valueStart];
              if (vFirst?.kind === "ident" && (vFirst.value === "includeFragment" || vFirst.value === "include")) {
                const ic = matchCallAt(tokens, p.valueStart);
                if (ic) {
                  const incArgs = splitTopLevelCommas(tokens, ic.openParen + 1, ic.closeParen);
                  const fragName =
                    vFirst.value === "includeFragment" && incArgs[0]
                      ? readIdent(tokens, incArgs[0].start, incArgs[0].end)
                      : undefined;
                  let incLimit: number | undefined;
                  let incOrderBy: string | undefined;
                  let incOn: string | undefined;
                  const optArg = vFirst.value === "includeFragment" ? incArgs[1] : incArgs[0];
                  if (optArg && tokens[optArg.start]?.value === "{") {
                    const oc = findMatchingClose(tokens, optArg.start);
                    if (oc !== -1) {
                      for (const op of parseObjectLiteral(tokens, optArg.start, oc)) {
                        if (op.key === "limit") incLimit = readNumberLiteral(tokens, op.valueStart, op.valueEnd);
                        else if (op.key === "orderBy") incOrderBy = sliceRaw(mod.source, tokens, op.valueStart, op.valueEnd);
                        else if (op.key === "on") incOn = sliceRaw(mod.source, tokens, op.valueStart, op.valueEnd);
                      }
                    }
                  }
                  includes.push({
                    field: p.key,
                    fragment: fragName,
                    on: incOn,
                    orderBy: incOrderBy,
                    limit: incLimit,
                    sourceSpan: { file: mod.id, line: p.keyToken.line, column: p.keyToken.column },
                  });
                }
              } else {
                selectedFields.push(p.key);
              }
            }
          }
        }
        registerNode(
          state,
          {
            id: makeNodeId("fragment", localName, mod.id, localName),
            kind: "fragment",
            name: localName,
            exportName: decl.exported ? localName : undefined,
            moduleId: mod.id,
            sourceSpan: span,
            placement: "shared",
            metadata: {
              extends: baseIdent,
              selectedFields: uniqueSorted(selectedFields),
              includes: includes.length > 0 ? includes : undefined,
              _extendsRef: { local: baseIdent, moduleId: mod.id },
            },
          },
          localName,
        );
        continue;
      }

      if (method === "withSurfaces" && call) {
        const args = splitTopLevelCommas(tokens, call.openParen + 1, call.closeParen);
        if (args[0] && tokens[args[0].start]?.value === "{") {
          const objClose = findMatchingClose(tokens, args[0].start);
          if (objClose !== -1) {
            const props = parseObjectLiteral(tokens, args[0].start, objClose);
            for (const prop of props) {
              const surfaceIdent = readIdent(tokens, prop.valueStart, prop.valueEnd);
              if (surfaceIdent) {
                const resolved = resolveSymbolTarget(mod, surfaceIdent, state.modules);
                const surfaceKey = resolved ? `${resolved.moduleId}#${resolved.name}` : `${mod.id}#${surfaceIdent}`;
                state.routeSurfaceBindings.set(prop.key, {
                  surfaceKey,
                  sourceSpan: { file: mod.id, line: prop.keyToken.line, column: prop.keyToken.column },
                });
              }
            }
          }
        }
        continue;
      }
    }

    // Standard factory calls: `callee(...)`
    if (first.kind !== "ident") continue;
    const callee = first.value;
    const call = matchCallAt(tokens, start);
    if (!call) continue;
    const args = splitTopLevelCommas(tokens, call.openParen + 1, call.closeParen);

    // 1. Drizzle table -> `tableFromDrizzle(drizzleTable, { name, ... })`
    if (callee === "tableFromDrizzle" || callee === "table" || callee === "serverTable" || callee === "defineTable") {
      let tableName = localName;
      let fields: FieldMetadata[] = [];
      let publish: PublishMetadata | undefined;
      let sourceTableRef: string | undefined;
      let requiredContext: string[] | undefined;
      let key: string | undefined;
      let versionColumn: string | undefined;
      let hasAuthorize: boolean | undefined;
      let hasScope: boolean | undefined;
      let authorizeOpaque: boolean | undefined;
      let scopeOpaque: boolean | undefined;
      let authorizeFields: string[] | undefined;
      let scopeFields: string[] | undefined;
      let scopeKey: string | undefined;
      let codecs: Record<string, string> | undefined;

      const inspectTableGuard = (
        kindLabel: "authorize" | "scope",
        vStart: number,
        vEnd: number,
      ): { readonly opaque: boolean; readonly fields: string[] } => {
        const raw = sliceRaw(mod.source, tokens, vStart, vEnd);
        if (/\.\.\.\w+/.test(raw) || /\b(row|r)\s*\[/.test(raw)) {
          return { opaque: true, fields: [] };
        }
        // Try to find inner row param name (for scope: ({ session }) => (row) => ... or authorize: ({ row }) => ...)
        let rowIdent: string | undefined;
        let lastArrow = -1;
        for (let k = vStart; k < vEnd; k++) {
          if (tokens[k]?.value === "=>") lastArrow = k;
        }
        if (kindLabel === "authorize") {
          rowIdent = "row";
        } else if (lastArrow !== -1) {
          // Look backward from lastArrow for `(row)` or `row`
          for (let k = lastArrow - 1; k >= vStart; k--) {
            if (tokens[k]?.value === ")" || tokens[k]?.value === "(") continue;
            if (tokens[k]?.kind === "ident") {
              rowIdent = tokens[k]!.value;
            }
            break;
          }
        }
        if (!rowIdent || lastArrow === -1) {
          return { opaque: true, fields: [] };
        }
        const readSet = new Set<string>();
        let sawOpaque = false;
        for (let k = lastArrow + 1; k < vEnd; k++) {
          if (tokens[k]?.kind === "ident" && tokens[k]!.value === rowIdent) {
            const next = tokens[k + 1]?.value;
            const prev = tokens[k - 1]?.value;
            if (prev === "...") {
              sawOpaque = true;
              break;
            }
            if (next === "." && tokens[k + 2]?.kind === "ident") {
              readSet.add(tokens[k + 2]!.value);
            } else if (next === "?.") {
              if (tokens[k + 2]?.kind === "ident") readSet.add(tokens[k + 2]!.value);
            } else if (next === "[") {
              sawOpaque = true;
              break;
            } else if (prev === "(" || prev === ",") {
              sawOpaque = true;
              break;
            }
          }
        }
        return { opaque: sawOpaque || readSet.size === 0, fields: uniqueSorted(readSet) };
      };

      if (callee === "tableFromDrizzle") {
        sourceTableRef = args[0] ? readIdent(tokens, args[0].start, args[0].end) : undefined;
        if (sourceTableRef) {
          const dz = resolveDrizzleTableAcrossModules(mod, sourceTableRef, state.modules);
          if (dz) {
            tableName = dz.sqlName;
            fields = [...dz.fields];
          }
        }
        if (args[1] && tokens[args[1].start]?.value === "{") {
          const oc = findMatchingClose(tokens, args[1].start);
          if (oc !== -1) {
            for (const p of parseObjectLiteral(tokens, args[1].start, oc)) {
              if (p.key === "name") tableName = readStringLiteral(tokens, p.valueStart, p.valueEnd) ?? tableName;
              else if (p.key === "key" || p.key === "keyColumn") key = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              else if (p.key === "versionColumn") versionColumn = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              else if (p.key === "scopeKey") scopeKey = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              else if (p.key === "authorize") {
                hasAuthorize = true;
                const info = inspectTableGuard("authorize", p.valueStart, p.valueEnd);
                if (info.opaque) authorizeOpaque = true;
                else if (info.fields.length > 0) authorizeFields = info.fields;
              } else if (p.key === "scope") {
                hasScope = true;
                const info = inspectTableGuard("scope", p.valueStart, p.valueEnd);
                if (info.opaque) scopeOpaque = true;
                else if (info.fields.length > 0) scopeFields = info.fields;
              } else if (p.key === "publish") publish = extractPublishSpec(mod, p.valueStart, p.valueEnd, state.modules);
              else if (p.key === "requiredContext") requiredContext = extractStringArray(tokens, p.valueStart, p.valueEnd, resolveArr);
              else if (p.key === "fields") {
                const extra = extractFieldsSpec(mod, p.valueStart, p.valueEnd, state.modules);
                if (extra.length > 0) fields = extra;
              }
            }
          }
        }
      } else {
        // `table("name", { ... })` or `defineTable({ name, fields, publish, ... })`
        let optArg = args[1];
        if (args[0]) {
          const maybeName = readStringLiteral(tokens, args[0].start, args[0].end);
          if (maybeName) {
            tableName = maybeName;
          } else if (tokens[args[0].start]?.value === "{") {
            optArg = args[0];
          }
        }
        if (optArg && tokens[optArg.start]?.value === "{") {
          const oc = findMatchingClose(tokens, optArg.start);
          if (oc !== -1) {
            for (const p of parseObjectLiteral(tokens, optArg.start, oc)) {
              if (p.key === "name") tableName = readStringLiteral(tokens, p.valueStart, p.valueEnd) ?? tableName;
              else if (p.key === "key" || p.key === "keyColumn") key = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              else if (p.key === "versionColumn") versionColumn = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              else if (p.key === "scopeKey") scopeKey = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              else if (p.key === "authorize") {
                hasAuthorize = true;
                const info = inspectTableGuard("authorize", p.valueStart, p.valueEnd);
                if (info.opaque) authorizeOpaque = true;
                else if (info.fields.length > 0) authorizeFields = info.fields;
              } else if (p.key === "scope") {
                hasScope = true;
                const info = inspectTableGuard("scope", p.valueStart, p.valueEnd);
                if (info.opaque) scopeOpaque = true;
                else if (info.fields.length > 0) scopeFields = info.fields;
              } else if (p.key === "fields" || p.key === "columns") {
                fields = extractFieldsSpec(mod, p.valueStart, p.valueEnd, state.modules);
              } else if (p.key === "publish") {
                publish = extractPublishSpec(mod, p.valueStart, p.valueEnd, state.modules);
              } else if (p.key === "requiredContext") {
                requiredContext = extractStringArray(tokens, p.valueStart, p.valueEnd, resolveArr);
              } else if (p.key === "codecs" && tokens[p.valueStart]?.value === "{") {
                const cc = findMatchingClose(tokens, p.valueStart);
                if (cc !== -1) {
                  codecs = {};
                  for (const cp of parseObjectLiteral(tokens, p.valueStart, cc)) {
                    const cv = readStringLiteral(tokens, cp.valueStart, cp.valueEnd);
                    if (cv) codecs[cp.key] = cv;
                  }
                }
              }
            }
          }
        }
      }

      // Apply publish metadata onto fields if present
      if (publish && fields.length > 0) {
        const privSet = new Set(publish.private ?? []);
        const roSet = new Set(publish.readOnly ?? []);
        fields = fields.map((f) => ({
          ...f,
          private: f.private || privSet.has(f.name) || undefined,
          readOnly: f.readOnly || roSet.has(f.name) || undefined,
        }));
      }

      registerNode(
        state,
        {
          id: makeNodeId("table", tableName, mod.id, localName),
          kind: "table",
          name: tableName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "server",
          metadata: {
            key: key ?? fields.find((f) => f.primaryKey)?.name ?? "id",
            versionColumn,
            hasAuthorize,
            hasScope,
            authorizeOpaque,
            scopeOpaque,
            authorizeFields,
            scopeFields,
            scopeKey,
            sourceTable: sourceTableRef,
            fields: fields.length > 0 ? fields : undefined,
            publish,
            requiredContext,
            codecs,
          },
        },
        localName,
      );
      continue;
    }

    // 2. `localTable("name", { key?, maxRows?, ttlMs?, persist?, broadcast? })`
    if (callee === "localTable") {
      const explicitName = args[0] ? readStringLiteral(tokens, args[0].start, args[0].end) : undefined;
      const name = explicitName ?? localName;
      let key: string | undefined;
      let maxRows: number | undefined;
      let ttlMs: number | string | undefined;
      let persist: string | undefined;
      let broadcast: boolean | undefined;

      if (args[1] && tokens[args[1].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[1].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[1].start, oc)) {
            if (p.key === "key") key = readStringLiteral(tokens, p.valueStart, p.valueEnd);
            else if (p.key === "maxRows") maxRows = readNumberLiteral(tokens, p.valueStart, p.valueEnd);
            else if (p.key === "ttlMs") {
              ttlMs =
                readNumberLiteral(tokens, p.valueStart, p.valueEnd) ??
                sliceRaw(mod.source, tokens, p.valueStart, p.valueEnd);
            } else if (p.key === "persist") {
              persist = readStringLiteral(tokens, p.valueStart, p.valueEnd);
            } else if (p.key === "broadcast") {
              broadcast = readBooleanLiteral(tokens, p.valueStart, p.valueEnd);
            }
          }
        }
      }

      registerNode(
        state,
        {
          id: makeNodeId("localTable", name, mod.id, localName),
          kind: "localTable",
          name,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "client",
          metadata: { key: key ?? "id", maxRows, ttlMs, persist, broadcast },
        },
        localName,
      );
      continue;
    }

    // 3. `localSingleton("name", initial, { persist?, broadcast? })`
    if (callee === "localSingleton") {
      const explicitName = args[0] ? readStringLiteral(tokens, args[0].start, args[0].end) : undefined;
      const name = explicitName ?? localName;
      let persist: string | undefined;
      let broadcast: boolean | undefined;
      const fields: FieldMetadata[] = [];

      if (args[1] && tokens[args[1].start]?.value === "{") {
        const ic = findMatchingClose(tokens, args[1].start);
        if (ic !== -1) {
          for (const p of parseObjectLiteral(tokens, args[1].start, ic)) {
            fields.push({ name: p.key });
          }
        }
      }
      if (args[2] && tokens[args[2].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[2].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[2].start, oc)) {
            if (p.key === "persist") persist = readStringLiteral(tokens, p.valueStart, p.valueEnd);
            else if (p.key === "broadcast") broadcast = readBooleanLiteral(tokens, p.valueStart, p.valueEnd);
          }
        }
      }

      registerNode(
        state,
        {
          id: makeNodeId("localSingleton", name, mod.id, localName),
          kind: "localSingleton",
          name,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "client",
          metadata: {
            persist,
            broadcast,
            fields: fields.length > 0 ? fields : undefined,
          },
        },
        localName,
      );
      continue;
    }

    // 4. `collectionOptions("id", ...)` / `localOnlyCollectionOptions(...)` / `localStorageCollectionOptions(...)`
    if (
      callee === "collectionOptions" ||
      callee === "localOnlyCollectionOptions" ||
      callee === "localStorageCollectionOptions" ||
      callee === "indexedDBCollectionOptions"
    ) {
      let name = localName;
      let persist: string | undefined;
      if (args[0]) {
        const lit = readStringLiteral(tokens, args[0].start, args[0].end);
        if (lit) name = lit;
        else if (tokens[args[0].start]?.value === "{") {
          const oc = findMatchingClose(tokens, args[0].start);
          if (oc !== -1) {
            for (const p of parseObjectLiteral(tokens, args[0].start, oc)) {
              if (p.key === "id") name = readStringLiteral(tokens, p.valueStart, p.valueEnd) ?? name;
              if (p.key === "storageKey" || p.key === "persist") {
                persist = readStringLiteral(tokens, p.valueStart, p.valueEnd);
              }
            }
          }
        }
      }
      registerNode(
        state,
        {
          id: makeNodeId("collection", name, mod.id, localName),
          kind: "collection",
          name,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "client",
          metadata: { persist },
        },
        localName,
      );
      continue;
    }

    // 5. `createDb({ ... })`
    if (callee === "createDb") {
      const tables: string[] = [];
      if (args[0] && tokens[args[0].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[0].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[0].start, oc)) {
            tables.push(p.key);
          }
        }
      }
      registerNode(
        state,
        {
          id: makeNodeId("db", localName, mod.id, localName),
          kind: "db",
          name: localName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "shared",
          metadata: { tables: uniqueSorted(tables) },
        },
        localName,
      );
      continue;
    }

    // 6. `fragment(tableRef, { ... })` / `defineFragment(...)`
    if (callee === "fragment" || callee === "defineFragment") {
      const tableRef = args[0] ? readIdent(tokens, args[0].start, args[0].end) : undefined;
      const selectedFields: string[] = [];
      const includes: IncludeMetadata[] = [];
      const fieldSpans: Array<{ readonly field: string; readonly span: SourceSpan }> = [];

      if (args[1] && tokens[args[1].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[1].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[1].start, oc)) {
            const vf = tokens[p.valueStart];
            if (vf?.kind === "ident" && (vf.value === "includeFragment" || vf.value === "include")) {
              const ic = matchCallAt(tokens, p.valueStart);
              if (ic) {
                const incArgs = splitTopLevelCommas(tokens, ic.openParen + 1, ic.closeParen);
                const fragName =
                  vf.value === "includeFragment" && incArgs[0]
                    ? readIdent(tokens, incArgs[0].start, incArgs[0].end)
                    : undefined;
                let incLimit: number | undefined;
                let incOrderBy: string | undefined;
                let incOn: string | undefined;
                const optArg = vf.value === "includeFragment" ? incArgs[1] : incArgs[0];
                if (optArg && tokens[optArg.start]?.value === "{") {
                  const ioc = findMatchingClose(tokens, optArg.start);
                  if (ioc !== -1) {
                    for (const op of parseObjectLiteral(tokens, optArg.start, ioc)) {
                      if (op.key === "limit") incLimit = readNumberLiteral(tokens, op.valueStart, op.valueEnd);
                      else if (op.key === "orderBy") incOrderBy = sliceRaw(mod.source, tokens, op.valueStart, op.valueEnd);
                      else if (op.key === "on") incOn = sliceRaw(mod.source, tokens, op.valueStart, op.valueEnd);
                    }
                  }
                }
                includes.push({
                  field: p.key,
                  fragment: fragName,
                  on: incOn,
                  orderBy: incOrderBy,
                  limit: incLimit,
                  sourceSpan: { file: mod.id, line: p.keyToken.line, column: p.keyToken.column },
                });
              }
            } else if (p.key === "select" && tokens[p.valueStart]?.value === "[") {
              const sel = extractStringArray(tokens, p.valueStart, p.valueEnd, resolveArr) ?? [];
              for (const s of sel) {
                selectedFields.push(s);
                fieldSpans.push({ field: s, span: { file: mod.id, line: p.keyToken.line, column: p.keyToken.column } });
              }
            } else {
              selectedFields.push(p.key);
              fieldSpans.push({ field: p.key, span: { file: mod.id, line: p.keyToken.line, column: p.keyToken.column } });
            }
          }
        }
      }

      const node = registerNode(
        state,
        {
          id: makeNodeId("fragment", localName, mod.id, localName),
          kind: "fragment",
          name: localName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "shared",
          metadata: {
            tableRef,
            selectedFields: uniqueSorted(selectedFields),
            includes: includes.length > 0 ? includes : undefined,
            _tableRef: tableRef ? { local: tableRef, moduleId: mod.id } : undefined,
            _fieldSpans: fieldSpans,
          },
        },
        localName,
      );
      if (tableRef) {
        const resolvedTable = resolveSymbolTarget(mod, tableRef, state.modules);
        if (!resolvedTable) {
          state.unresolvedRefs.push({
            ownerName: node.name,
            ownerKind: "fragment",
            refName: tableRef,
            refKind: "table",
            sourceSpan: span,
          });
        }
      }
      continue;
    }

    // 7. `view(...)`, `defineView(...)`, `defineDerivedView(...)`
    if (callee === "view" || callee === "defineView" || callee === "defineDerivedView") {
      let explicitName: string | undefined;
      let dynamicNameExpr: string | undefined;
      let configArg: { start: number; end: number } | undefined;

      if (callee === "view") {
        if (args.length >= 2) {
          explicitName = readStringLiteral(tokens, args[0]!.start, args[0]!.end);
          if (!explicitName) dynamicNameExpr = sliceRaw(mod.source, tokens, args[0]!.start, args[0]!.end);
          configArg = args[1];
        } else {
          configArg = args[0];
        }
      } else {
        configArg = args[0];
      }

      if (!configArg || tokens[configArg.start]?.value !== "{") {
        registerNode(
          state,
          {
            id: makeNodeId("opaque", explicitName ?? localName, mod.id, localName),
            kind: "opaque",
            name: explicitName ?? localName,
            exportName: decl.exported ? localName : undefined,
            moduleId: mod.id,
            sourceSpan: span,
            metadata: {
              opaqueReason: `Dynamic ${callee}(...) configuration cannot be statically analyzed`,
              descriptor: options.descriptors?.[localName],
            },
          },
          localName,
        );
        continue;
      }

      const cfgClose = findMatchingClose(tokens, configArg.start);
      if (cfgClose === -1) continue;
      const props = parseObjectLiteral(tokens, configArg.start, cfgClose);

      let fromIsSingleView = false;
      let fromSingleIdent: string | undefined;
      const fromTables: string[] = [];
      const fromTableRefs: Array<{ alias: string; local: string; moduleId: string }> = [];
      const withViews: string[] = [];
      const stateRefs: string[] = [];
      const params: Record<string, string> = {};
      let hasFilter = false;
      let hasMap = false;
      let wireProjection: string | undefined;
      let viewScopeKey: string | undefined;
      let queryInfo: ExtractedQueryInfo | undefined;
      let filterSpan: SourceSpan | undefined;
      let filterBodyRange: { start: number; end: number } | undefined;
      let mapBodyRange: { start: number; end: number } | undefined;
      let filterSource: string | undefined;
      let mapSource: string | undefined;

      for (const p of props) {
        if (p.key === "name") {
          const lit = readStringLiteral(tokens, p.valueStart, p.valueEnd);
          if (lit) explicitName = lit;
          else dynamicNameExpr = sliceRaw(mod.source, tokens, p.valueStart, p.valueEnd);
        } else if (p.key === "from" || p.key === "tables") {
          if (tokens[p.valueStart]?.value === "{") {
            const fc = findMatchingClose(tokens, p.valueStart);
            if (fc !== -1) {
              for (const fp of parseObjectLiteral(tokens, p.valueStart, fc)) {
                const ident = fp.shorthand ? fp.key : readIdent(tokens, fp.valueStart, fp.valueEnd) ?? fp.key;
                fromTables.push(fp.key);
                fromTableRefs.push({ alias: fp.key, local: ident, moduleId: mod.id });
              }
            }
          } else {
            const ident = readIdent(tokens, p.valueStart, p.valueEnd);
            if (ident) {
              fromIsSingleView = true;
              fromSingleIdent = ident;
            }
          }
        } else if (p.key === "with" && tokens[p.valueStart]?.value === "{") {
          const wc = findMatchingClose(tokens, p.valueStart);
          if (wc !== -1) {
            for (const wp of parseObjectLiteral(tokens, p.valueStart, wc)) {
              const ident = wp.shorthand ? wp.key : readIdent(tokens, wp.valueStart, wp.valueEnd) ?? wp.key;
              withViews.push(ident);
            }
          }
        } else if (p.key === "state" && tokens[p.valueStart]?.value === "{") {
          const sc = findMatchingClose(tokens, p.valueStart);
          if (sc !== -1) {
            for (const sp of parseObjectLiteral(tokens, p.valueStart, sc)) {
              const ident = sp.shorthand ? sp.key : readIdent(tokens, sp.valueStart, sp.valueEnd) ?? sp.key;
              stateRefs.push(ident);
            }
          }
        } else if (p.key === "params" && tokens[p.valueStart]?.value === "{") {
          const pc = findMatchingClose(tokens, p.valueStart);
          if (pc !== -1) {
            for (const pp of parseObjectLiteral(tokens, p.valueStart, pc)) {
              const raw = sliceRaw(mod.source, tokens, pp.valueStart, pp.valueEnd);
              const m = raw.match(/param\.(\w+)/);
              params[pp.key] = m ? m[1]! : raw;
            }
          }
        } else if (p.key === "filter") {
          hasFilter = true;
          filterSpan = { file: mod.id, line: p.keyToken.line, column: p.keyToken.column };
          filterBodyRange = { start: p.valueStart, end: p.valueEnd };
          filterSource = sliceRaw(mod.source, tokens, p.valueStart, p.valueEnd);
        } else if (p.key === "map") {
          hasMap = true;
          mapBodyRange = { start: p.valueStart, end: p.valueEnd };
          mapSource = sliceRaw(mod.source, tokens, p.valueStart, p.valueEnd);
        } else if (p.key === "wireProjection") {
          wireProjection = readStringLiteral(tokens, p.valueStart, p.valueEnd);
        } else if (p.key === "scopeKey") {
          viewScopeKey = readStringLiteral(tokens, p.valueStart, p.valueEnd);
        } else if (p.key === "query") {
          queryInfo = extractQueryMetadata(mod, p.valueStart, p.valueEnd);
        }
      }

      if (dynamicNameExpr) {
        registerNode(
          state,
          {
            id: makeNodeId("opaque", localName, mod.id, localName),
            kind: "opaque",
            name: localName,
            exportName: decl.exported ? localName : undefined,
            moduleId: mod.id,
            sourceSpan: span,
            metadata: {
              opaqueReason: `Dynamic view name expression "${dynamicNameExpr}" cannot be statically resolved`,
              descriptor: options.descriptors?.[localName],
            },
          },
          localName,
        );
        continue;
      }

      const isDerived = callee === "defineDerivedView" || fromIsSingleView;
      const viewName = explicitName ?? localName;
      const kind: ApplicationNodeKind = isDerived ? "derivedView" : "view";
      const allTables = uniqueSorted([...fromTables, ...(queryInfo?.tables ?? [])]);
      const explicitRootTable = !isDerived ? (queryInfo?.rootTable ?? fromTables[0]) : undefined;
      const orderedFromTables: string[] = [];
      for (const tName of [
        ...(explicitRootTable ? [explicitRootTable] : []),
        ...(queryInfo?.fromTablesInOrder ?? []),
        ...fromTables,
        ...(queryInfo?.tables ?? []),
      ]) {
        if (tName && !orderedFromTables.includes(tName)) orderedFromTables.push(tName);
      }
      const selectExprEntries = queryInfo?.selectExpressions
        ? Object.keys(queryInfo.selectExpressions)
        : [];
      const limitKind = !isDerived ? (queryInfo?.limitKind ?? "none") : undefined;

      const node = registerNode(
        state,
        {
          id: makeNodeId(kind, viewName, mod.id, localName),
          kind,
          name: viewName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: isDerived ? "client" : "server",
          metadata: {
            from: isDerived ? fromSingleIdent : orderedFromTables,
            rootTable: explicitRootTable,
            tables: allTables.length > 0 ? allTables : undefined,
            with: withViews.length > 0 ? withViews : undefined,
            state: stateRefs.length > 0 ? stateRefs : undefined,
            params: Object.keys(params).length > 0 ? params : undefined,
            where: queryInfo && queryInfo.where.length > 0 ? queryInfo.where : undefined,
            orderBy: queryInfo && queryInfo.orderBy.length > 0 ? queryInfo.orderBy : undefined,
            groupBy: queryInfo && queryInfo.groupBy.length > 0 ? queryInfo.groupBy : undefined,
            aggregates: queryInfo && queryInfo.aggregates.length > 0 ? queryInfo.aggregates : undefined,
            limit: queryInfo?.limit,
            limitKind,
            hasDynamicLimit: limitKind === "dynamic" ? true : undefined,
            dynamicLimitExpr: limitKind === "dynamic" ? queryInfo?.dynamicLimitExpr : undefined,
            selectedFields:
              queryInfo && queryInfo.selectedFields.length > 0 ? queryInfo.selectedFields : undefined,
            selectExpressions:
              queryInfo && selectExprEntries.length > 0 ? queryInfo.selectExpressions : undefined,
            includes: queryInfo && queryInfo.includes.length > 0 ? queryInfo.includes : undefined,
            hasJoins: queryInfo ? queryInfo.joins.length > 0 : undefined,
            joins: queryInfo && queryInfo.joins.length > 0 ? queryInfo.joins : undefined,
            joinDescriptors:
              queryInfo && queryInfo.joinDescriptors.length > 0 ? queryInfo.joinDescriptors : undefined,
            filter: hasFilter || undefined,
            map: hasMap || undefined,
            filterSource: isDerived ? filterSource : undefined,
            mapSource: isDerived ? mapSource : undefined,
            wireProjection,
            scopeKey: viewScopeKey,
            _fragmentRef: queryInfo?.fragmentRef
              ? { local: queryInfo.fragmentRef, moduleId: mod.id }
              : undefined,
            _fromTableRefs: fromTableRefs,
            _fromViewRef: fromSingleIdent ? { local: fromSingleIdent, moduleId: mod.id } : undefined,
            _withRefs: withViews.map((w) => ({ local: w, moduleId: mod.id })),
            _stateRefs: stateRefs.map((s) => ({ local: s, moduleId: mod.id })),
            _queryFieldRefs: queryInfo?.fieldRefs,
            _filterSpan: filterSpan,
          },
        },
        localName,
      );

      // Scan derivedView filter & map callbacks for `row.<field>` reads, includes, and opaque row escapes
      if (isDerived && fromSingleIdent && (filterBodyRange || mapBodyRange)) {
        const readFields: Array<{ field: string; span: SourceSpan }> = [];
        const includeReads: FieldDemandInclude[] = [];
        let derivedOpaqueReason: string | undefined;

        const scanDerivedRange = (range: { start: number; end: number }, label: "filter" | "map") => {
          const analysis = analyzeRowCallbackTokens(mod, range.start, range.end);
          for (const f of analysis.fields) readFields.push(f);
          for (const inc of analysis.includeFields) includeReads.push(inc);
          if (analysis.opaqueReason && !derivedOpaqueReason) {
            derivedOpaqueReason = `${label}() in "${viewName}": ${analysis.opaqueReason}`;
          }
          return analysis;
        };

        if (filterBodyRange) scanDerivedRange(filterBodyRange, "filter");
        if (mapBodyRange) {
          const mapAnalysis = scanDerivedRange(mapBodyRange, "map");
          if (!mapAnalysis.opaqueReason && (mapAnalysis.fields.length > 0 || mapAnalysis.includeFields.length > 0)) {
            node.metadata.derivedMapAnalyzed = true;
          }
        }
        if (readFields.length > 0) {
          node.metadata._derivedRowFieldReads = readFields;
          node.metadata.derivedRowFieldReads = uniqueSorted(readFields.map((r) => r.field));
        }
        if (includeReads.length > 0) {
          node.metadata.derivedIncludeReads = includeReads;
        }
        if (derivedOpaqueReason) {
          node.metadata.derivedOpaqueReason = derivedOpaqueReason;
        }
      }
      continue;
    }

    // 8. `defineDerivedValue({ name, from, compute })`
    if (callee === "defineDerivedValue") {
      let name = localName;
      const fromViews: string[] = [];
      if (args[0] && tokens[args[0].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[0].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[0].start, oc)) {
            if (p.key === "name") name = readStringLiteral(tokens, p.valueStart, p.valueEnd) ?? name;
            else if (p.key === "from" && tokens[p.valueStart]?.value === "{") {
              const fc = findMatchingClose(tokens, p.valueStart);
              if (fc !== -1) {
                for (const fp of parseObjectLiteral(tokens, p.valueStart, fc)) {
                  const ident = fp.shorthand ? fp.key : readIdent(tokens, fp.valueStart, fp.valueEnd) ?? fp.key;
                  fromViews.push(ident);
                }
              }
            }
          }
        }
      }
      registerNode(
        state,
        {
          id: makeNodeId("derivedValue", name, mod.id, localName),
          kind: "derivedValue",
          name,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "client",
          metadata: {
            from: fromViews,
            _withRefs: fromViews.map((v) => ({ local: v, moduleId: mod.id })),
          },
        },
        localName,
      );
      continue;
    }

    // 9. `defineSurface({ views?, writes?, state?, services? }, (req) => ...)`
    if (callee === "defineSurface") {
      const viewsMap: Array<{ alias: string; local: string }> = [];
      const writes: string[] = [];
      const stateRefs: string[] = [];
      const services: string[] = [];

      if (args[0] && tokens[args[0].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[0].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[0].start, oc)) {
            if (p.key === "views" && tokens[p.valueStart]?.value === "{") {
              const vc = findMatchingClose(tokens, p.valueStart);
              if (vc !== -1) {
                for (const vp of parseObjectLiteral(tokens, p.valueStart, vc)) {
                  const ident = vp.shorthand ? vp.key : readIdent(tokens, vp.valueStart, vp.valueEnd) ?? vp.key;
                  viewsMap.push({ alias: vp.key, local: ident });
                }
              }
            } else if (p.key === "writes" && tokens[p.valueStart]?.value === "{") {
              const wc = findMatchingClose(tokens, p.valueStart);
              if (wc !== -1) {
                for (const wp of parseObjectLiteral(tokens, p.valueStart, wc)) {
                  writes.push(wp.shorthand ? wp.key : readIdent(tokens, wp.valueStart, wp.valueEnd) ?? wp.key);
                }
              }
            } else if (p.key === "state" && tokens[p.valueStart]?.value === "{") {
              const sc = findMatchingClose(tokens, p.valueStart);
              if (sc !== -1) {
                for (const sp of parseObjectLiteral(tokens, p.valueStart, sc)) {
                  stateRefs.push(sp.shorthand ? sp.key : readIdent(tokens, sp.valueStart, sp.valueEnd) ?? sp.key);
                }
              }
            } else if (p.key === "services" && tokens[p.valueStart]?.value === "{") {
              const svc = findMatchingClose(tokens, p.valueStart);
              if (svc !== -1) {
                for (const sp of parseObjectLiteral(tokens, p.valueStart, svc)) {
                  services.push(sp.key);
                }
              }
            }
          }
        }
      }

      const surfaceNode = registerNode(
        state,
        {
          id: makeNodeId("surface", localName, mod.id, localName),
          kind: "surface",
          name: localName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "client",
          metadata: {
            views: viewsMap.map((v) => v.local),
            writes: writes.length > 0 ? uniqueSorted(writes) : undefined,
            state: stateRefs.length > 0 ? uniqueSorted(stateRefs) : undefined,
            services: services.length > 0 ? uniqueSorted(services) : undefined,
            _viewRefs: viewsMap.map((v) => ({ alias: v.alias, local: v.local, moduleId: mod.id })),
            _writeRefs: writes.map((w) => ({ local: w, moduleId: mod.id })),
            _stateRefs: stateRefs.map((s) => ({ local: s, moduleId: mod.id })),
          },
        },
        localName,
      );

      // Scan surface render body for nested relation reads and per-view field demands
      if (args[1]) {
        scanConsumerBodyForReads(state, mod, args[1].start, args[1].end, surfaceNode.id);
        const extractedSurfaceDemands = extractSurfaceViewDemands(
          mod,
          args[1].start,
          args[1].end,
          viewsMap,
        );
        if (extractedSurfaceDemands.length > 0) {
          surfaceNode.metadata._rawSurfaceDemands = extractedSurfaceDemands;
          surfaceNode.metadata.surfaceBodyAnalyzed = true;
        }
      }
      continue;
    }

    // 10. `defineRoute(...)` standalone
    if (callee === "defineRoute") {
      extractRoutesInSlice(state, mod, start, end);
      continue;
    }

    // 11. `defineRouter({ routes, globalViews?, fallbackId? })`
    if (callee === "defineRouter") {
      const globalViews: string[] = [];
      let routesRef: string | undefined;
      if (args[0] && tokens[args[0].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[0].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[0].start, oc)) {
            if (p.key === "routes") {
              if (tokens[p.valueStart]?.value === "[") {
                extractRoutesInSlice(state, mod, p.valueStart, p.valueEnd);
              } else {
                routesRef = readIdent(tokens, p.valueStart, p.valueEnd);
              }
            } else if (p.key === "globalViews" && tokens[p.valueStart]?.value === "[") {
              const gc = findMatchingClose(tokens, p.valueStart);
              if (gc !== -1) {
                for (const item of splitTopLevelCommas(tokens, p.valueStart + 1, gc)) {
                  const id = readIdent(tokens, item.start, item.end);
                  if (id) globalViews.push(id);
                }
              }
            }
          }
        }
      }
      registerNode(
        state,
        {
          id: makeNodeId("router", localName, mod.id, localName),
          kind: "router",
          name: localName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "shared",
          metadata: {
            globalViews: globalViews.length > 0 ? globalViews : undefined,
            _globalViewRefs: globalViews.map((g) => ({ local: g, moduleId: mod.id })),
            _routesRef: routesRef,
          },
        },
        localName,
      );
      continue;
    }

    // 12. `defineAction({ name, ... })`
    if (callee === "defineAction") {
      let name = localName;
      if (args[0] && tokens[args[0].start]?.value === "{") {
        const oc = findMatchingClose(tokens, args[0].start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, args[0].start, oc)) {
            if (p.key === "name") name = readStringLiteral(tokens, p.valueStart, p.valueEnd) ?? name;
          }
        }
      }
      registerNode(
        state,
        {
          id: makeNodeId("action", name, mod.id, localName),
          kind: "action",
          name,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "server",
          metadata: {},
        },
        localName,
      );
      continue;
    }

    // 13. `defineForm(...)` / `defineModelForm(...)` / `createForm(...)`
    if (callee === "defineForm" || callee === "defineModelForm" || callee === "createForm") {
      let name = localName;
      let targetTable: string | undefined;
      const formFields: string[] = [];
      let providedContext: string[] | undefined;
      const enumOptions: Record<string, readonly string[]> = {};

      let cfgArg = args[0];
      if (args.length >= 2) {
        const maybeTarget = readIdent(tokens, args[0]!.start, args[0]!.end);
        const maybeName = readStringLiteral(tokens, args[0]!.start, args[0]!.end);
        if (maybeName) name = maybeName;
        else if (maybeTarget) targetTable = maybeTarget;
        cfgArg = args[1];
      }

      if (cfgArg && tokens[cfgArg.start]?.value === "{") {
        const oc = findMatchingClose(tokens, cfgArg.start);
        if (oc !== -1) {
          for (const p of parseObjectLiteral(tokens, cfgArg.start, oc)) {
            if (p.key === "name") name = readStringLiteral(tokens, p.valueStart, p.valueEnd) ?? name;
            else if (p.key === "table" || p.key === "target" || p.key === "entity") {
              targetTable =
                readIdent(tokens, p.valueStart, p.valueEnd) ??
                readStringLiteral(tokens, p.valueStart, p.valueEnd);
            } else if (p.key === "fields") {
              if (tokens[p.valueStart]?.value === "[") {
                const arr = extractStringArray(tokens, p.valueStart, p.valueEnd, resolveArr) ?? [];
                formFields.push(...arr);
              } else if (tokens[p.valueStart]?.value === "{") {
                const fc = findMatchingClose(tokens, p.valueStart);
                if (fc !== -1) {
                  for (const fp of parseObjectLiteral(tokens, p.valueStart, fc)) {
                    formFields.push(fp.key);
                    if (tokens[fp.valueStart]?.value === "{") {
                      const fcc = findMatchingClose(tokens, fp.valueStart);
                      if (fcc !== -1) {
                        for (const fsub of parseObjectLiteral(tokens, fp.valueStart, fcc)) {
                          if (fsub.key === "options" || fsub.key === "choices" || fsub.key === "enum") {
                            const vals = extractStringArray(tokens, fsub.valueStart, fsub.valueEnd, resolveArr);
                            if (vals) enumOptions[fp.key] = vals;
                          }
                        }
                      }
                    }
                  }
                }
              }
            } else if (p.key === "context" || p.key === "providedContext") {
              if (tokens[p.valueStart]?.value === "[") {
                providedContext = extractStringArray(tokens, p.valueStart, p.valueEnd, resolveArr);
              } else if (tokens[p.valueStart]?.value === "{") {
                const cc = findMatchingClose(tokens, p.valueStart);
                if (cc !== -1) {
                  providedContext = parseObjectLiteral(tokens, p.valueStart, cc).map((cp) => cp.key);
                }
              }
            } else if (p.key === "options" && tokens[p.valueStart]?.value === "{") {
              const optc = findMatchingClose(tokens, p.valueStart);
              if (optc !== -1) {
                for (const op of parseObjectLiteral(tokens, p.valueStart, optc)) {
                  const vals = extractStringArray(tokens, op.valueStart, op.valueEnd, resolveArr);
                  if (vals) enumOptions[op.key] = vals;
                }
              }
            }
          }
        }
      }

      registerNode(
        state,
        {
          id: makeNodeId("form", name, mod.id, localName),
          kind: "form",
          name,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "shared",
          metadata: {
            formTarget: targetTable,
            formFields: formFields.length > 0 ? uniqueSorted(formFields) : undefined,
            providedContext,
            enumOptions: Object.keys(enumOptions).length > 0 ? enumOptions : undefined,
            _targetTableRef: targetTable ? { local: targetTable, moduleId: mod.id } : undefined,
          },
        },
        localName,
      );
      continue;
    }

    // 14. `defineUrlState(...)` / `defineFilters(...)` / `defineModelFilters(...)`
    if (callee === "defineUrlState" || callee === "defineFilters" || callee === "defineModelFilters") {
      const target = args[0] ? readIdent(tokens, args[0].start, args[0].end) : undefined;
      registerNode(
        state,
        {
          id: makeNodeId("filters", localName, mod.id, localName),
          kind: "filters",
          name: localName,
          exportName: decl.exported ? localName : undefined,
          moduleId: mod.id,
          sourceSpan: span,
          placement: "client",
          metadata: {
            from: target,
          },
        },
        localName,
      );
      continue;
    }

    // 15. Dynamic/opaque exported declarations matching UIVM factory naming conventions
    if (
      decl.exported &&
      /^(create|make|build).*(View|Table|Fragment|Route|Form|Surface)$/.test(callee) &&
      callee !== "createDb"
    ) {
      registerNode(
        state,
        {
          id: makeNodeId("opaque", localName, mod.id, localName),
          kind: "opaque",
          name: localName,
          exportName: localName,
          moduleId: mod.id,
          sourceSpan: span,
          metadata: {
            opaqueReason: `Dynamic factory call "${callee}(...)" cannot be statically analyzed`,
            descriptor: options.descriptors?.[localName],
          },
        },
        localName,
      );
    }
  }

  // Scan the entire module for consumer reads, uncleaned mounts, hydrate checks, and SSR browser global captures
  scanModuleRuntimePatterns(state, mod);
}

interface RowCallbackAnalysis {
  readonly fields: Array<{ readonly field: string; readonly span: SourceSpan }>;
  readonly includeFields: FieldDemandInclude[];
  readonly opaqueReason?: string;
  readonly opaqueSpan?: SourceSpan;
}

function analyzeRowCallbackTokens(
  mod: ParsedModuleInfo,
  start: number,
  end: number,
  forcedRowParam?: string,
  forcedBodyStart?: number,
): RowCallbackAnalysis {
  const tokens = mod.tokens;
  const fields: Array<{ readonly field: string; readonly span: SourceSpan }> = [];
  const includeMap = new Map<string, { cols: Set<string> | "*" | "count-only"; hasBody: boolean }>();
  let opaqueReason: string | undefined;
  let opaqueSpan: SourceSpan | undefined;

  let rowParam = forcedRowParam;
  let bodyStart = forcedBodyStart ?? -1;

  if (!rowParam || bodyStart === -1) {
    let arrowIdx = -1;
    let depth = 0;
    for (let k = start; k < end; k++) {
      const v = tokens[k]?.value;
      if (v === "(" || v === "{" || v === "[") depth++;
      else if (v === ")" || v === "}" || v === "]") depth = Math.max(0, depth - 1);
      else if (v === "=>" && depth === 0) {
        arrowIdx = k;
        break;
      }
    }
    if (arrowIdx === -1) return { fields, includeFields: [] };
    bodyStart = arrowIdx + 1;

    // Check destructured first param `({ id, title }) => ...` or `({ ...rest }) => ...`
    let pStart = start;
    if (tokens[pStart]?.value === "(") pStart++;
    if (tokens[pStart]?.value === "{") {
      const close = findMatchingClose(tokens, pStart);
      if (close !== -1 && close < arrowIdx) {
        for (let k = pStart + 1; k < close; k++) {
          if (tokens[k]?.value === "...") {
            opaqueReason = "Rest spread in destructured row parameter widens projection to '*'";
            opaqueSpan = { file: mod.id, line: tokens[k]!.line, column: tokens[k]!.column };
            return { fields, includeFields: [], opaqueReason, opaqueSpan };
          }
          if (tokens[k]?.kind === "ident" && tokens[k - 1]?.value !== ":") {
            fields.push({
              field: tokens[k]!.value,
              span: { file: mod.id, line: tokens[k]!.line, column: tokens[k]!.column },
            });
          }
        }
        return { fields, includeFields: [] };
      }
    } else if (tokens[pStart]?.kind === "ident") {
      rowParam = tokens[pStart]!.value;
    }
  }

  if (!rowParam || bodyStart === -1) return { fields, includeFields: [] };

  for (let k = bodyStart; k < end; k++) {
    const tok = tokens[k]!;
    if (tok.kind !== "ident" || tok.value !== rowParam) continue;
    const prev = tokens[k - 1]?.value;
    const next = tokens[k + 1]?.value;

    // Ignore property keys `{ row: ... }` or `.row`
    if (prev === "." || prev === "?." || (next === ":" && prev !== "?")) continue;

    // Object spread `{ ...row }`
    if (prev === "...") {
      opaqueReason = `Object spread "...${rowParam}" requires full row`;
      opaqueSpan = { file: mod.id, line: tok.line, column: tok.column };
      break;
    }

    // Dynamic subscript `row[key]`
    if (next === "[") {
      const idxTok = tokens[k + 2];
      if (idxTok?.kind === "string" && tokens[k + 3]?.value === "]") {
        fields.push({
          field: idxTok.value,
          span: { file: mod.id, line: idxTok.line, column: idxTok.column },
        });
      } else {
        opaqueReason = `Dynamic property subscript "${rowParam}[...]" requires full row`;
        opaqueSpan = { file: mod.id, line: tok.line, column: tok.column };
        break;
      }
      continue;
    }

    // Property access `row.field` or `row?.field`
    if ((next === "." || next === "?.") && tokens[k + 2]?.kind === "ident") {
      const fieldName = tokens[k + 2]!.value;
      const fieldSpan: SourceSpan = {
        file: mod.id,
        line: tokens[k + 2]!.line,
        column: tokens[k + 2]!.column,
      };
      const afterField = tokens[k + 3]?.value;
      const afterField2 = tokens[k + 4]?.value;

      // Check for count-only include patterns:
      // `row.<inc>.keys().length`, `row.<inc>.length`, `row.<inc>.count()`
      if (
        (afterField === "." || afterField === "?.") &&
        afterField2 === "keys" &&
        tokens[k + 5]?.value === "(" &&
        tokens[k + 6]?.value === ")" &&
        tokens[k + 7]?.value === "." &&
        tokens[k + 8]?.value === "length"
      ) {
        const cur = includeMap.get(fieldName);
        if (!cur) includeMap.set(fieldName, { cols: "count-only", hasBody: false });
        continue;
      }
      if (
        (afterField === "." || afterField === "?.") &&
        afterField2 === "count" &&
        tokens[k + 5]?.value === "(" &&
        tokens[k + 6]?.value === ")"
      ) {
        const cur = includeMap.get(fieldName);
        if (!cur) includeMap.set(fieldName, { cols: "count-only", hasBody: false });
        continue;
      }
      if (
        (afterField === "." || afterField === "?.") &&
        (afterField2 === "map" || afterField2 === "forEach" || afterField2 === "filter") &&
        tokens[k + 5]?.value === "("
      ) {
        const close = findMatchingClose(tokens, k + 5);
        if (close !== -1 && close < end) {
          const childAnalysis = analyzeRowCallbackTokens(mod, k + 6, close);
          if (childAnalysis.opaqueReason) {
            includeMap.set(fieldName, { cols: "*", hasBody: true });
          } else {
            let cur = includeMap.get(fieldName);
            if (!cur || cur.cols === "count-only") {
              cur = { cols: new Set<string>(), hasBody: true };
              includeMap.set(fieldName, cur);
            }
            cur.hasBody = true;
            if (cur.cols !== "*" && cur.cols !== "count-only") {
              for (const cf of childAnalysis.fields) cur.cols.add(cf.field);
            }
          }
          continue;
        }
      }

      fields.push({ field: fieldName, span: fieldSpan });
      continue;
    }

    // Passing `row` directly as an argument to an opaque function `fn(row)` or `JSON.stringify(row)`
    if ((prev === "(" || prev === ",") && (next === ")" || next === ",")) {
      opaqueReason = `Row "${rowParam}" escapes to an opaque function call`;
      opaqueSpan = { file: mod.id, line: tok.line, column: tok.column };
      break;
    }
  }

  const includeFields: FieldDemandInclude[] = [];
  for (const [field, info] of [...includeMap.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    includeFields.push({
      field,
      columns:
        info.cols === "*"
          ? "*"
          : info.cols === "count-only"
            ? "count-only"
            : uniqueSorted(info.cols),
    });
  }

  return { fields, includeFields, opaqueReason, opaqueSpan };
}

interface RawSurfaceDemand {
  readonly viewAlias: string;
  readonly viewLocal: string;
  readonly columns: readonly string[] | "*";
  readonly includeFields?: readonly FieldDemandInclude[];
  readonly wideningReason?: string;
  readonly sourceSpan?: SourceSpan;
}

function extractSurfaceViewDemands(
  mod: ParsedModuleInfo,
  start: number,
  end: number,
  viewsMap: readonly { readonly alias: string; readonly local: string }[],
): RawSurfaceDemand[] {
  if (viewsMap.length === 0) return [];
  const tokens = mod.tokens;
  const aliasToLocal = new Map(viewsMap.map((v) => [v.alias, v.local]));
  const agg = new Map<
    string,
    {
      columns: Set<string>;
      includeFields: Map<string, Set<string> | "*" | "count-only">;
      widened: boolean;
      wideningReason?: string;
      sourceSpan?: SourceSpan;
    }
  >();

  const ensureEntry = (alias: string) => {
    let e = agg.get(alias);
    if (!e) {
      e = { columns: new Set(), includeFields: new Map(), widened: false };
      agg.set(alias, e);
    }
    return e;
  };

  const mergeAnalysis = (alias: string, analysis: RowCallbackAnalysis) => {
    const e = ensureEntry(alias);
    if (analysis.opaqueReason) {
      e.widened = true;
      e.wideningReason = e.wideningReason ?? analysis.opaqueReason;
      e.sourceSpan = e.sourceSpan ?? analysis.opaqueSpan;
    }
    for (const f of analysis.fields) {
      e.columns.add(f.field);
      e.sourceSpan = e.sourceSpan ?? f.span;
    }
    for (const inc of analysis.includeFields) {
      const prev = e.includeFields.get(inc.field);
      if (!prev) {
        e.includeFields.set(
          inc.field,
          inc.columns === "*"
            ? "*"
            : inc.columns === "count-only"
              ? "count-only"
              : new Set(inc.columns),
        );
      } else if (inc.columns === "*") {
        e.includeFields.set(inc.field, "*");
      } else if (inc.columns !== "count-only" && prev !== "*") {
        const nextSet = prev === "count-only" ? new Set<string>() : prev;
        for (const c of inc.columns) nextSet.add(c);
        e.includeFields.set(inc.field, nextSet);
      }
    }
  };

  // Track local variable aliases bound to `req.views.<alias>` or `views.<alias>`
  const localVarToViewAlias = new Map<string, string>();
  // Also handle destructuring in surface callback header: `({ views: { issues } }) => ...`
  let arrowIdx = -1;
  let hdrDepth = 0;
  for (let i = start; i < end; i++) {
    const v = tokens[i]?.value;
    if (v === "(" || v === "{" || v === "[") hdrDepth++;
    else if (v === ")" || v === "}" || v === "]") hdrDepth = Math.max(0, hdrDepth - 1);
    else if (v === "=>" && hdrDepth === 0) {
      arrowIdx = i;
      break;
    }
  }
  if (arrowIdx !== -1) {
    for (let i = start; i < arrowIdx; i++) {
      if (tokens[i]?.kind === "ident" && aliasToLocal.has(tokens[i]!.value)) {
        const alias = tokens[i]!.value;
        if (tokens[i + 1]?.value === ":" && tokens[i + 2]?.kind === "ident") {
          localVarToViewAlias.set(tokens[i + 2]!.value, alias);
        } else {
          localVarToViewAlias.set(alias, alias);
        }
      }
    }
  }

  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;

    // Detect `const foo = req.views.<alias>` or `const foo = views.<alias>`
    if (
      (tok.value === "const" || tok.value === "let") &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 2]?.value === "="
    ) {
      const varName = tokens[i + 1]!.value;
      // Match `req.views.<alias>` or `views.<alias>`
      if (
        tokens[i + 3]?.kind === "ident" &&
        tokens[i + 4]?.value === "." &&
        tokens[i + 5]?.value === "views" &&
        tokens[i + 6]?.value === "." &&
        tokens[i + 7]?.kind === "ident" &&
        aliasToLocal.has(tokens[i + 7]!.value)
      ) {
        localVarToViewAlias.set(varName, tokens[i + 7]!.value);
      } else if (
        tokens[i + 3]?.value === "views" &&
        tokens[i + 4]?.value === "." &&
        tokens[i + 5]?.kind === "ident" &&
        aliasToLocal.has(tokens[i + 5]!.value)
      ) {
        localVarToViewAlias.set(varName, tokens[i + 5]!.value);
      }
    }

    // Identify any token sequence ending at index `aliasIdx` referencing a declared surface view alias
    let matchedAlias: string | undefined;
    let afterIdx = -1;
    if (
      tok.kind === "ident" &&
      aliasToLocal.has(tok.value) &&
      tokens[i - 1]?.value === "." &&
      tokens[i - 2]?.value === "views"
    ) {
      matchedAlias = tok.value;
      afterIdx = i + 1;
    } else if (
      tok.kind === "ident" &&
      localVarToViewAlias.has(tok.value) &&
      tokens[i - 1]?.value !== "." &&
      tokens[i - 1]?.value !== ":" &&
      i > arrowIdx
    ) {
      matchedAlias = localVarToViewAlias.get(tok.value);
      afterIdx = i + 1;
    }

    if (!matchedAlias || afterIdx === -1) continue;

    // Optional `.values()` or `.rows` intermediate chain
    let cur = afterIdx;
    if (tokens[cur]?.value === "." && tokens[cur + 1]?.value === "rows") cur += 2;
    if (
      tokens[cur]?.value === "." &&
      tokens[cur + 1]?.value === "values" &&
      tokens[cur + 2]?.value === "(" &&
      tokens[cur + 3]?.value === ")"
    ) {
      cur += 4;
    }

    // Pattern A: `<view>.map((item) => ...)` / `.forEach(...)` / `.filter(...)`
    if (
      tokens[cur]?.value === "." &&
      (tokens[cur + 1]?.value === "map" ||
        tokens[cur + 1]?.value === "forEach" ||
        tokens[cur + 1]?.value === "filter") &&
      tokens[cur + 2]?.value === "("
    ) {
      const close = findMatchingClose(tokens, cur + 2);
      if (close !== -1 && close < end) {
        const analysis = analyzeRowCallbackTokens(mod, cur + 3, close);
        mergeAnalysis(matchedAlias, analysis);
      }
      continue;
    }

    // Pattern B: `<view>.first()?.field` or `<view>.value(id)?.field`
    if (
      tokens[cur]?.value === "." &&
      (tokens[cur + 1]?.value === "first" || tokens[cur + 1]?.value === "value") &&
      tokens[cur + 2]?.value === "("
    ) {
      const close = findMatchingClose(tokens, cur + 2);
      if (
        close !== -1 &&
        (tokens[close + 1]?.value === "." || tokens[close + 1]?.value === "?.") &&
        tokens[close + 2]?.kind === "ident"
      ) {
        const e = ensureEntry(matchedAlias);
        e.columns.add(tokens[close + 2]!.value);
        e.sourceSpan = e.sourceSpan ?? {
          file: mod.id,
          line: tokens[close + 2]!.line,
          column: tokens[close + 2]!.column,
        };
      }
      continue;
    }

    // Pattern C: `h.for(() => <view>, (item) => ...)` or `h.list(<view>, (item) => ...)`
    // Look backward for `(` of h.for/h.list call
    if (tokens[cur]?.value === ",") {
      const nextCallArgStart = cur + 1;
      // Find matching closing paren of enclosing call
      let openParen = -1;
      let d = 0;
      for (let back = i - 1; back >= start; back--) {
        const bv = tokens[back]?.value;
        if (bv === ")") d++;
        else if (bv === "(") {
          if (d === 0) {
            openParen = back;
            break;
          }
          d--;
        }
      }
      if (openParen !== -1) {
        const closeParen = findMatchingClose(tokens, openParen);
        if (closeParen !== -1 && nextCallArgStart < closeParen) {
          const analysis = analyzeRowCallbackTokens(mod, nextCallArgStart, closeParen);
          if (analysis.fields.length > 0 || analysis.includeFields.length > 0 || analysis.opaqueReason) {
            mergeAnalysis(matchedAlias, analysis);
          }
        }
      }
    }
  }

  const out: RawSurfaceDemand[] = [];
  for (const [alias, info] of [...agg.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const viewLocal = aliasToLocal.get(alias)!;
    const incList: FieldDemandInclude[] = [];
    for (const [field, cols] of [...info.includeFields.entries()].sort(([a], [b]) =>
      a < b ? -1 : 1,
    )) {
      incList.push({
        field,
        columns:
          cols === "*" ? "*" : cols === "count-only" ? "count-only" : uniqueSorted(cols),
      });
    }
    out.push({
      viewAlias: alias,
      viewLocal,
      columns: info.widened ? "*" : uniqueSorted(info.columns),
      ...(incList.length > 0 ? { includeFields: incList } : {}),
      ...(info.wideningReason ? { wideningReason: info.wideningReason } : {}),
      ...(info.sourceSpan ? { sourceSpan: info.sourceSpan } : {}),
    });
  }
  return out;
}

function scanConsumerBodyForReads(
  state: InternalAnalysisState,
  mod: ParsedModuleInfo,
  start: number,
  end: number,
  consumerNodeId?: string,
): void {
  const tokens = mod.tokens;
  for (let i = start; i < end; i++) {
    const tok = tokens[i]!;
    // Pattern 1: `<expr>.<relField>.keys().length` or `<relField>.keys().length`
    if (
      tok.kind === "ident" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2]!.value === "keys" &&
      tokens[i + 3]?.value === "(" &&
      tokens[i + 4]?.value === ")" &&
      tokens[i + 5]?.value === "." &&
      tokens[i + 6]?.kind === "ident" &&
      tokens[i + 6]!.value === "length"
    ) {
      state.consumerReads.push({
        consumerModuleId: mod.id,
        consumerNodeId,
        targetField: tok.value,
        countOnly: true,
        sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
      });
      continue;
    }

    // Pattern 2: `<relField>().keys().length`
    if (
      tok.kind === "ident" &&
      tokens[i + 1]?.value === "(" &&
      tokens[i + 2]?.value === ")" &&
      tokens[i + 3]?.value === "." &&
      tokens[i + 4]?.value === "keys" &&
      tokens[i + 5]?.value === "(" &&
      tokens[i + 6]?.value === ")" &&
      tokens[i + 7]?.value === "." &&
      tokens[i + 8]?.value === "length"
    ) {
      state.consumerReads.push({
        consumerModuleId: mod.id,
        consumerNodeId,
        targetField: tok.value,
        countOnly: true,
        sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
      });
      continue;
    }

    // Pattern 3: iterating over `<expr>.<relField>` and accessing non-count child property e.g. `comment.body`
    // Detect `h.for(() => row().comments, (c) => ... c.body)` or `.comments.map((c) => c.body)`
    if (
      tok.kind === "ident" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      (tokens[i + 2]!.value === "map" || tokens[i + 2]!.value === "forEach" || tokens[i + 2]!.value === "filter") &&
      tokens[i + 3]?.value === "("
    ) {
      const close = findMatchingClose(tokens, i + 3);
      if (close !== -1 && close < end) {
        let paramName: string | undefined;
        let arrow = -1;
        for (let k = i + 4; k < close; k++) {
          if (tokens[k]?.value === "=>") {
            arrow = k;
            break;
          }
          if (!paramName && tokens[k]?.kind === "ident") paramName = tokens[k]!.value;
        }
        if (paramName && arrow !== -1) {
          for (let k = arrow + 1; k < close - 2; k++) {
            if (
              tokens[k]?.kind === "ident" &&
              tokens[k]!.value === paramName &&
              tokens[k + 1]?.value === "." &&
              tokens[k + 2]?.kind === "ident"
            ) {
              state.consumerReads.push({
                consumerModuleId: mod.id,
                consumerNodeId,
                targetField: tok.value,
                subField: tokens[k + 2]!.value,
                countOnly: false,
                sourceSpan: { file: mod.id, line: tokens[k + 2]!.line, column: tokens[k + 2]!.column },
              });
            }
          }
        }
      }
    }
  }
}

function scanModuleRuntimePatterns(state: InternalAnalysisState, mod: ParsedModuleInfo): void {
  const tokens = mod.tokens;

  // Also scan module-level consumer reads (for non-defineSurface components / plain functions)
  scanConsumerBodyForReads(state, mod, 0, tokens.length);

  // Check for `client.mount(...)` / `client.subscribeEvents(...)` without disposal
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    // Detect `client.mount(...)` or `*.mount(...)` or `*.subscribeEvents(...)`
    if (
      tok.kind === "ident" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident" &&
      (tokens[i + 2]!.value === "mount" || tokens[i + 2]!.value === "subscribeEvents") &&
      tokens[i + 3]?.value === "("
    ) {
      const prev = tokens[i - 1]?.value;
      const isReturned = prev === "return" || prev === "=>";
      const isPassedAsArg = prev === "(" || prev === ",";
      const isAssigned = prev === "=";

      if (!isReturned && !isPassedAsArg && !isAssigned) {
        // Standalone statement with discarded handle!
        state.uncleanedCalls.push({
          callee: `${tok.value}.${tokens[i + 2]!.value}`,
          moduleId: mod.id,
          sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
        });
      } else if (isAssigned && i >= 2 && tokens[i - 2]?.kind === "ident") {
        const varName = tokens[i - 2]!.value;
        // Check if `varName` is ever disposed, called, returned, or passed to cleanup in the rest of the module
        let cleaned = false;
        for (let k = i + 4; k < tokens.length; k++) {
          if (tokens[k]?.kind === "ident" && tokens[k]!.value === varName) {
            const next = tokens[k + 1]?.value;
            const before = tokens[k - 1]?.value;
            if (
              next === "(" ||
              (next === "." &&
                (tokens[k + 2]?.value === "dispose" ||
                  tokens[k + 2]?.value === "close" ||
                  tokens[k + 2]?.value === "unsubscribe")) ||
              before === "return" ||
              before === "(" ||
              before === ","
            ) {
              cleaned = true;
              break;
            }
          }
        }
        if (!cleaned) {
          state.uncleanedCalls.push({
            callee: `${tok.value}.${tokens[i + 2]!.value}`,
            moduleId: mod.id,
            sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
          });
        }
      }
    }

    // Detect explicit `hydrate(..., { planFingerprint: "..." })` or `fingerprint: "..."`
    if (
      tok.kind === "ident" &&
      (tok.value === "hydrate" || tok.value === "hydratePlan") &&
      tokens[i + 1]?.value === "("
    ) {
      const close = findMatchingClose(tokens, i + 1);
      if (close !== -1) {
        for (let k = i + 2; k < close - 2; k++) {
          if (
            tokens[k]?.kind === "ident" &&
            (tokens[k]!.value === "planFingerprint" || tokens[k]!.value === "fingerprint") &&
            tokens[k + 1]?.value === ":" &&
            tokens[k + 2]?.kind === "string"
          ) {
            state.hydrateChecks.push({
              expectedFingerprint: tokens[k + 2]!.value,
              sourceSpan: { file: mod.id, line: tokens[k]!.line, column: tokens[k]!.column },
            });
          }
        }
      }
    }

    // Detect unguarded browser-only globals in shared modules
    if (
      mod.role === "shared" &&
      tok.kind === "ident" &&
      BROWSER_ONLY_GLOBALS.has(tok.value) &&
      tokens[i - 1]?.value !== "." &&
      tokens[i - 1]?.value !== "typeof" &&
      tokens[i + 1]?.value !== ":"
    ) {
      // Check if guarded by `typeof <global> !== "undefined"` on same or nearby earlier lines
      const guarded = mod.source
        .slice(Math.max(0, tok.start - 160), tok.start)
        .includes(`typeof ${tok.value}`);
      if (!guarded) {
        state.browserGlobalCaptures.push({
          globalName: tok.value,
          moduleId: mod.id,
          sourceSpan: { file: mod.id, line: tok.line, column: tok.column },
        });
      }
    }
  }
}

// ============================================================================
// Cross-Module Linking, Resolution & Diagnostics Engine
// ============================================================================

function findNodeByLocalRef(
  state: InternalAnalysisState,
  moduleId: string,
  localName: string,
): MutableNode | undefined {
  const direct = state.nodesBySymbol.get(`${moduleId}#${localName}`);
  if (direct) return direct;
  const mod = state.modules.get(moduleId);
  if (mod) {
    const target = resolveSymbolTarget(mod, localName, state.modules);
    if (target) {
      const resolved = state.nodesBySymbol.get(`${target.moduleId}#${target.name}`);
      if (resolved) return resolved;
    }
  }
  const byName = state.nodesByName.get(localName);
  return byName?.[0];
}

function linkGraphAndComputeMetadata(state: InternalAnalysisState): void {
  // 1. Module import edges
  for (const mod of state.modules.values()) {
    for (const imp of mod.imports) {
      if (imp.resolvedModuleId) {
        addEdge(
          state,
          "imports",
          `module:${mod.id}`,
          `module:${imp.resolvedModuleId}`,
          "declared",
          imp.isTypeOnly ? "type-only" : undefined,
          imp.sourceSpan,
        );
      }
    }
  }

  // 2. Fragment inheritance (`extends`, cycle-safe recursive resolution) and table resolution
  const resolvedFragments = new Set<string>();
  const resolveFragmentExtends = (node: MutableNode, visiting: Set<string>): void => {
    if (resolvedFragments.has(node.id) || visiting.has(node.id)) return;
    visiting.add(node.id);
    const extRef = node.metadata._extendsRef as { local: string; moduleId: string } | undefined;
    if (extRef) {
      const parentFrag = findNodeByLocalRef(state, extRef.moduleId, extRef.local);
      if (parentFrag && parentFrag.kind === "fragment" && parentFrag.id !== node.id) {
        resolveFragmentExtends(parentFrag, visiting);
        node.metadata.tableRef = node.metadata.tableRef ?? parentFrag.metadata.tableRef;
        node.metadata._tableRef = node.metadata._tableRef ?? parentFrag.metadata._tableRef;
        const inheritedFields: string[] = parentFrag.metadata.selectedFields ?? [];
        const ownFields: string[] = node.metadata.selectedFields ?? [];
        node.metadata.selectedFields = uniqueSorted([...inheritedFields, ...ownFields]);
        const inheritedIncludes: IncludeMetadata[] = parentFrag.metadata.includes ?? [];
        const ownIncludes: IncludeMetadata[] = node.metadata.includes ?? [];
        if (inheritedIncludes.length > 0 || ownIncludes.length > 0) {
          node.metadata.includes = [...inheritedIncludes, ...ownIncludes];
        }
        addEdge(state, "reads", node.id, parentFrag.id, "declared", "extends", node.sourceSpan);
      }
    }
    visiting.delete(node.id);
    resolvedFragments.add(node.id);
  };

  for (const node of state.nodes) {
    if (node.kind !== "fragment") continue;
    resolveFragmentExtends(node, new Set<string>());

    const tableRef = node.metadata._tableRef as { local: string; moduleId: string } | undefined;
    const tableNode = tableRef ? findNodeByLocalRef(state, tableRef.moduleId, tableRef.local) : undefined;
    if (tableNode) {
      node.metadata.tableRef = tableNode.name;
      addEdge(state, "reads", node.id, tableNode.id, "declared", undefined, node.sourceSpan);

      // Validate fragment projected fields against table schema (UIVM101)
      const knownFields = new Set<string>(
        ((tableNode.metadata.fields as FieldMetadata[] | undefined) ?? []).map((f) => f.name),
      );
      if (knownFields.size > 0) {
        const fieldSpans = (node.metadata._fieldSpans as Array<{ field: string; span: SourceSpan }> | undefined) ?? [];
        for (const fsItem of fieldSpans) {
          if (!knownFields.has(fsItem.field)) {
            state.fieldChecks.push({
              ownerName: node.name,
              ownerNodeId: node.id,
              tableName: tableNode.name,
              fieldName: fsItem.field,
              context: "fragment",
              sourceSpan: fsItem.span,
              relatedSpan: tableNode.sourceSpan,
            });
          }
        }
      }
    }

    // Resolve fragment includes
    const incs = (node.metadata.includes as IncludeMetadata[] | undefined) ?? [];
    if (incs.length > 0) {
      const enriched: IncludeMetadata[] = [];
      for (const inc of incs) {
        let targetTable = inc.targetTable;
        let projectedFields = inc.projectedFields;
        let childFragNode: MutableNode | undefined;
        if (inc.fragment) {
          childFragNode = findNodeByLocalRef(state, node.moduleId, inc.fragment);
          if (childFragNode && childFragNode.kind === "fragment") {
            targetTable = childFragNode.metadata.tableRef ?? targetTable;
            projectedFields = childFragNode.metadata.selectedFields ?? projectedFields;
            addEdge(state, "includes", node.id, childFragNode.id, "declared", inc.field, inc.sourceSpan);
          } else {
            state.unresolvedRefs.push({
              ownerName: node.name,
              ownerKind: "fragment",
              refName: inc.fragment,
              refKind: "fragment",
              sourceSpan: inc.sourceSpan ?? node.sourceSpan,
            });
          }
        }

        // Validate relationship `on` keys against parent & child table schemas (UIVM101)
        if (inc.on && tableNode && childFragNode) {
          const childTableRef = childFragNode.metadata._tableRef as { local: string; moduleId: string } | undefined;
          const childTableNode = childTableRef
            ? findNodeByLocalRef(state, childTableRef.moduleId, childTableRef.local)
            : undefined;
          validateIncludeOnClause(state, node, inc, tableNode, childTableNode);
        }

        enriched.push({
          ...inc,
          targetTable,
          projectedFields,
        });
      }
      node.metadata.includes = enriched;
    }
  }

  // 3. Views, Derived Views, Derived Values
  for (const node of state.nodes) {
    if (node.kind === "view") {
      const fromTableRefs =
        (node.metadata._fromTableRefs as Array<{ alias?: string; local: string; moduleId: string }> | undefined) ?? [];
      let hasServerTable = false;
      let hasClientTable = false;
      const resolvedTables: string[] = [];
      const resolvedServerTables: string[] = [];
      const tableNodeByName = new Map<string, MutableNode>();
      const aliasToResolvedTable = new Map<string, string>();

      for (const ref of fromTableRefs) {
        const target = findNodeByLocalRef(state, ref.moduleId, ref.local);
        if (target) {
          resolvedTables.push(target.name);
          tableNodeByName.set(ref.local, target);
          tableNodeByName.set(target.name, target);
          aliasToResolvedTable.set(ref.local, target.name);
          aliasToResolvedTable.set(target.name, target.name);
          if (ref.alias) {
            tableNodeByName.set(ref.alias, target);
            aliasToResolvedTable.set(ref.alias, target.name);
          }
          addEdge(state, "reads", node.id, target.id, "declared", undefined, node.sourceSpan);
          if (target.kind === "table") {
            hasServerTable = true;
            resolvedServerTables.push(target.name);
          }
          else if (
            target.kind === "localTable" ||
            target.kind === "localSingleton" ||
            target.kind === "collection"
          ) {
            hasClientTable = true;
          }
        } else {
          state.unresolvedRefs.push({
            ownerName: node.name,
            ownerKind: "view",
            refName: ref.local,
            refKind: "table",
            sourceSpan: node.sourceSpan,
          });
        }
      }

      if (resolvedTables.length > 0) {
        node.metadata.tables = uniqueSorted(resolvedTables);
      }
      if (typeof node.metadata.rootTable === "string") {
        node.metadata.rootTable =
          aliasToResolvedTable.get(node.metadata.rootTable) ??
          tableNodeByName.get(node.metadata.rootTable)?.name ??
          node.metadata.rootTable;
      } else if (resolvedServerTables.length > 0) {
        node.metadata.rootTable = resolvedServerTables[0];
      } else if (resolvedTables.length > 0) {
        node.metadata.rootTable = resolvedTables[0];
      }
      if (Array.isArray(node.metadata.from)) {
        const orderedFrom: string[] = [];
        const rawFrom = [
          ...(typeof node.metadata.rootTable === "string" ? [node.metadata.rootTable] : []),
          ...(node.metadata.from as string[]),
        ];
        for (const f of rawFrom) {
          const resolved = aliasToResolvedTable.get(f) ?? tableNodeByName.get(f)?.name ?? f;
          if (resolved && !orderedFrom.includes(resolved)) orderedFrom.push(resolved);
        }
        node.metadata.from = orderedFrom;
      }
      if (hasServerTable && hasClientTable) node.placement = "hybrid";
      else if (hasClientTable && !hasServerTable) node.placement = "client";
      else node.placement = "server";

      // Attach fragment projection & includes if view uses `Fragment.select(...)`
      const fragRef = node.metadata._fragmentRef as { local: string; moduleId: string } | undefined;
      if (fragRef) {
        const fragNode = findNodeByLocalRef(state, fragRef.moduleId, fragRef.local);
        if (fragNode && fragNode.kind === "fragment") {
          addEdge(state, "reads", node.id, fragNode.id, "declared", "fragment", node.sourceSpan);
          const mergedFields = uniqueSorted([
            ...((node.metadata.selectedFields as string[] | undefined) ?? []),
            ...((fragNode.metadata.selectedFields as string[] | undefined) ?? []),
          ]);
          if (mergedFields.length > 0) node.metadata.selectedFields = mergedFields;
          if (fragNode.metadata.includes) {
            node.metadata.includes = [
              ...((node.metadata.includes as IncludeMetadata[] | undefined) ?? []),
              ...(fragNode.metadata.includes as IncludeMetadata[]),
            ];
          }
        }
      }

      // Resolve joinDescriptors table names and emit join edges
      if (node.metadata.joinDescriptors && Array.isArray(node.metadata.joinDescriptors)) {
        const resolvedJoinDescs: JoinMetadata[] = [];
        const resolvedJoinStrings: string[] = [];
        for (const jd of node.metadata.joinDescriptors as JoinMetadata[]) {
          const resolvedTbl = aliasToResolvedTable.get(jd.table) ?? tableNodeByName.get(jd.table)?.name ?? jd.table;
          const nextJd: JoinMetadata = {
            kind: jd.kind,
            table: resolvedTbl,
            alias: jd.alias,
            ...(jd.on ? { on: jd.on } : {}),
          };
          resolvedJoinDescs.push(nextJd);
          resolvedJoinStrings.push(`${nextJd.kind}:${nextJd.table}:${nextJd.alias}${nextJd.on ? `:${nextJd.on}` : ""}`);
          const target = tableNodeByName.get(resolvedTbl) ?? state.nodesByName.get(resolvedTbl)?.[0];
          if (target) {
            addEdge(state, "joins", node.id, target.id, "declared", nextJd.kind, node.sourceSpan);
          }
        }
        node.metadata.joinDescriptors = resolvedJoinDescs;
        node.metadata.joins = resolvedJoinStrings;
      } else if (node.metadata.joins) {
        for (const j of node.metadata.joins as string[]) {
          const tableName = j.split(":")[1];
          if (tableName) {
            const target = tableNodeByName.get(tableName) ?? state.nodesByName.get(tableName)?.[0];
            if (target) {
              addEdge(state, "joins", node.id, target.id, "declared", j.split(":")[0], node.sourceSpan);
            }
          }
        }
      }

      // Validate query field references against known table schemas (UIVM101) & resolve canonical table names
      const qRefs = (node.metadata._queryFieldRefs as ExtractedQueryInfo["fieldRefs"] | undefined) ?? [];
      const resolvedFieldRefs: Array<{
        readonly alias: string;
        readonly table: string;
        readonly field: string;
        readonly context: "select" | "where" | "orderBy" | "relation";
        readonly sourceSpan: SourceSpan;
      }> = [];
      for (const qr of qRefs) {
        const tbl = tableNodeByName.get(qr.alias);
        resolvedFieldRefs.push({
          ...qr,
          table: tbl?.name ?? aliasToResolvedTable.get(qr.alias) ?? qr.alias,
        });
        if (!tbl) continue;
        const knownFields = new Set<string>(
          ((tbl.metadata.fields as FieldMetadata[] | undefined) ?? []).map((f) => f.name),
        );
        if (knownFields.size > 0 && !knownFields.has(qr.field)) {
          state.fieldChecks.push({
            ownerName: node.name,
            ownerNodeId: node.id,
            tableName: tbl.name,
            fieldName: qr.field,
            context: qr.context,
            sourceSpan: qr.sourceSpan,
            relatedSpan: tbl.sourceSpan,
          });
        }
      }
      if (resolvedFieldRefs.length > 0) {
        node.metadata._queryFieldRefs = resolvedFieldRefs;
      }
      if (node.metadata.selectExpressions && aliasToResolvedTable.size > 0) {
        const resolvedSelectExprs: Record<string, string> = {};
        for (const [key, expr] of Object.entries(
          node.metadata.selectExpressions as Record<string, string>,
        )) {
          const dotIdx = expr.indexOf(".");
          if (dotIdx > 0) {
            const prefix = expr.slice(0, dotIdx);
            const rest = expr.slice(dotIdx);
            const resolvedPrefix = aliasToResolvedTable.get(prefix);
            if (resolvedPrefix && /^[A-Za-z_$][\w$]*$/.test(prefix)) {
              resolvedSelectExprs[key] = `${resolvedPrefix}${rest}`;
              continue;
            }
          }
          resolvedSelectExprs[key] = expr;
        }
        node.metadata.selectExpressions = resolvedSelectExprs;
      }
    } else if (node.kind === "derivedView" || node.kind === "derivedValue") {
      const fromRef = node.metadata._fromViewRef as { local: string; moduleId: string } | undefined;
      if (fromRef) {
        const parentView = findNodeByLocalRef(state, fromRef.moduleId, fromRef.local);
        if (parentView) {
          node.metadata.from = parentView.name;
          addEdge(state, "reads", node.id, parentView.id, "declared", "from", node.sourceSpan);

          // Check derivedView row.<field> reads against parentView's closed projection (UIVM101)
          const parentFields = parentView.metadata.selectedFields as string[] | undefined;
          const parentIncludes = (parentView.metadata.includes as IncludeMetadata[] | undefined) ?? [];
          const rowReads =
            (node.metadata._derivedRowFieldReads as Array<{ field: string; span: SourceSpan }> | undefined) ?? [];
          if (parentFields && parentFields.length > 0 && rowReads.length > 0) {
            const allowed = new Set([...parentFields, ...parentIncludes.map((inc) => inc.field)]);
            for (const rr of rowReads) {
              if (!allowed.has(rr.field)) {
                state.fieldChecks.push({
                  ownerName: node.name,
                  ownerNodeId: node.id,
                  tableName: parentView.name,
                  fieldName: rr.field,
                  context: "consumer",
                  sourceSpan: rr.span,
                  relatedSpan: parentView.sourceSpan,
                });
              }
            }
          }
        } else {
          state.unresolvedRefs.push({
            ownerName: node.name,
            ownerKind: node.kind,
            refName: fromRef.local,
            refKind: "view",
            sourceSpan: node.sourceSpan,
          });
        }
      }

      const withRefs = (node.metadata._withRefs as Array<{ local: string; moduleId: string }> | undefined) ?? [];
      const resolvedWith: string[] = [];
      for (const wr of withRefs) {
        const target = findNodeByLocalRef(state, wr.moduleId, wr.local);
        if (target) {
          resolvedWith.push(target.name);
          addEdge(state, "reads", node.id, target.id, "declared", "with", node.sourceSpan);
        }
      }
      if (resolvedWith.length > 0) node.metadata.with = uniqueSorted(resolvedWith);

      const stateRefs = (node.metadata._stateRefs as Array<{ local: string; moduleId: string }> | undefined) ?? [];
      const resolvedState: string[] = [];
      for (const sr of stateRefs) {
        const target = findNodeByLocalRef(state, sr.moduleId, sr.local);
        if (target) {
          resolvedState.push(target.name);
          addEdge(state, "reads", node.id, target.id, "declared", "state", node.sourceSpan);
        }
      }
      if (resolvedState.length > 0) node.metadata.state = uniqueSorted(resolvedState);
    }
  }

  // 4. Surfaces
  for (const node of state.nodes) {
    if (node.kind !== "surface") continue;
    const viewRefs =
      (node.metadata._viewRefs as Array<{ alias: string; local: string; moduleId: string }> | undefined) ?? [];
    const resolvedViews: string[] = [];
    const aliasToResolvedView = new Map<string, string>();
    for (const vr of viewRefs) {
      const target = findNodeByLocalRef(state, vr.moduleId, vr.local);
      if (target) {
        resolvedViews.push(target.name);
        aliasToResolvedView.set(vr.alias, target.name);
        aliasToResolvedView.set(vr.local, target.name);
        addEdge(state, "reads", node.id, target.id, "declared", vr.alias, node.sourceSpan);
      }
    }
    if (resolvedViews.length > 0) node.metadata.views = uniqueSorted(resolvedViews);

    const rawSurfaceDemands = node.metadata._rawSurfaceDemands as readonly RawSurfaceDemand[] | undefined;
    if (rawSurfaceDemands && rawSurfaceDemands.length > 0) {
      node.metadata.surfaceDemands = rawSurfaceDemands.map((rd) => ({
        viewName: aliasToResolvedView.get(rd.viewAlias) ?? aliasToResolvedView.get(rd.viewLocal) ?? rd.viewLocal,
        columns: rd.columns,
        ...(rd.includeFields ? { includeFields: rd.includeFields } : {}),
        ...(rd.wideningReason ? { wideningReason: rd.wideningReason } : {}),
        ...(rd.sourceSpan ? { sourceSpan: rd.sourceSpan } : {}),
      }));
    }

    const writeRefs = (node.metadata._writeRefs as Array<{ local: string; moduleId: string }> | undefined) ?? [];
    for (const wr of writeRefs) {
      const target = findNodeByLocalRef(state, wr.moduleId, wr.local);
      if (target) addEdge(state, "writes", node.id, target.id, "declared", undefined, node.sourceSpan);
    }

    const stateRefs = (node.metadata._stateRefs as Array<{ local: string; moduleId: string }> | undefined) ?? [];
    for (const sr of stateRefs) {
      const target = findNodeByLocalRef(state, sr.moduleId, sr.local);
      if (target) addEdge(state, "reads", node.id, target.id, "declared", "state", node.sourceSpan);
    }
  }

  // 5. Routes & Routers
  for (const node of state.nodes) {
    if (node.kind === "route") {
      const viewRefs =
        (node.metadata._viewRefs as Array<{ local: string; moduleId: string; span: SourceSpan }> | undefined) ?? [];
      const resolvedViews: string[] = [];
      for (const vr of viewRefs) {
        const target = findNodeByLocalRef(state, vr.moduleId, vr.local);
        if (target) {
          resolvedViews.push(target.name);
          addEdge(state, "route-owns", node.id, target.id, "declared", undefined, vr.span);
        } else {
          state.unresolvedRefs.push({
            ownerName: node.name,
            ownerKind: "route",
            refName: vr.local,
            refKind: "view",
            sourceSpan: vr.span,
          });
        }
      }
      if (resolvedViews.length > 0) node.metadata.views = uniqueSorted(resolvedViews);

      // Attach surface from inline `surface:` or `.withSurfaces({ routeId: Surface })`
      let surfaceNode: MutableNode | undefined;
      const inlineSurf = node.metadata._surfaceRef as { local: string; moduleId: string } | undefined;
      if (inlineSurf) {
        surfaceNode = findNodeByLocalRef(state, inlineSurf.moduleId, inlineSurf.local);
      }
      const boundSurf = state.routeSurfaceBindings.get(node.name);
      if (!surfaceNode && boundSurf) {
        surfaceNode = state.nodesBySymbol.get(boundSurf.surfaceKey);
      }
      if (surfaceNode) {
        node.metadata.surface = surfaceNode.name;
        addEdge(state, "renders", node.id, surfaceNode.id, "declared", undefined, boundSurf?.sourceSpan ?? node.sourceSpan);
      }
    } else if (node.kind === "router") {
      const gvRefs =
        (node.metadata._globalViewRefs as Array<{ local: string; moduleId: string }> | undefined) ?? [];
      const resolved: string[] = [];
      for (const g of gvRefs) {
        const target = findNodeByLocalRef(state, g.moduleId, g.local);
        if (target) {
          resolved.push(target.name);
          addEdge(state, "route-owns", node.id, target.id, "declared", "global", node.sourceSpan);
        }
      }
      if (resolved.length > 0) node.metadata.globalViews = uniqueSorted(resolved);
    } else if (node.kind === "form") {
      const targetRef = node.metadata._targetTableRef as { local: string; moduleId: string } | undefined;
      if (targetRef) {
        const tbl = findNodeByLocalRef(state, targetRef.moduleId, targetRef.local);
        if (tbl) {
          node.metadata.formTarget = tbl.name;
          addEdge(state, "writes", node.id, tbl.id, "declared", undefined, node.sourceSpan);
        }
      }
    }
  }
}

function validateIncludeOnClause(
  state: InternalAnalysisState,
  ownerFrag: MutableNode,
  inc: IncludeMetadata,
  parentTable: MutableNode,
  childTable?: MutableNode,
): void {
  if (!inc.on) return;
  // Parse `(parentParam, childParam) => eq(childParam.colA, parentParam.colB)`
  const m = inc.on.match(/^\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*=>([\s\S]+)$/);
  if (!m) return;
  const parentParam = m[1]!;
  const childParam = m[2]!;
  const body = m[3]!;

  const parentFields = new Set<string>(
    ((parentTable.metadata.fields as FieldMetadata[] | undefined) ?? []).map((f) => f.name),
  );
  const childFields = new Set<string>(
    ((childTable?.metadata.fields as FieldMetadata[] | undefined) ?? []).map((f) => f.name),
  );

  const re = new RegExp(`\\b(${parentParam}|${childParam})\\.(\\w+)`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const param = match[1]!;
    const col = match[2]!;
    if (param === parentParam && parentFields.size > 0 && !parentFields.has(col)) {
      state.fieldChecks.push({
        ownerName: ownerFrag.name,
        ownerNodeId: ownerFrag.id,
        tableName: parentTable.name,
        fieldName: col,
        context: "relation",
        sourceSpan: inc.sourceSpan ?? ownerFrag.sourceSpan,
        relatedSpan: parentTable.sourceSpan,
      });
    } else if (param === childParam && childTable && childFields.size > 0 && !childFields.has(col)) {
      state.fieldChecks.push({
        ownerName: ownerFrag.name,
        ownerNodeId: ownerFrag.id,
        tableName: childTable.name,
        fieldName: col,
        context: "relation",
        sourceSpan: inc.sourceSpan ?? ownerFrag.sourceSpan,
        relatedSpan: childTable.sourceSpan,
      });
    }
  }
}

// ============================================================================
// Structured Diagnostics Rules (UIVM101 - UIVM301)
// ============================================================================

function computeNodeFingerprint(node: MutableNode): string {
  const cleanMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node.metadata)) {
    if (!k.startsWith("_") && v !== undefined) {
      if (k === "surfaceDemands" && Array.isArray(v)) {
        cleanMeta[k] = v.map((d: Record<string, unknown>) => {
          const { sourceSpan: _ignored, ...rest } = d;
          return rest;
        });
      } else if (k === "includes" && Array.isArray(v)) {
        cleanMeta[k] = v.map((inc: Record<string, unknown>) => {
          const { sourceSpan: _ignored, ...rest } = inc;
          return rest;
        });
      } else {
        cleanMeta[k] = v;
      }
    }
  }
  const rawQueryFieldRefs = node.metadata._queryFieldRefs as
    | ReadonlyArray<{ readonly alias: string; readonly table?: string; readonly field: string; readonly context: string }>
    | undefined;
  if (rawQueryFieldRefs && rawQueryFieldRefs.length > 0) {
    cleanMeta.queryFieldRefs = uniqueSorted(
      rawQueryFieldRefs.map((r) => `${r.context}:${r.table ?? r.alias}.${r.field}`),
    );
  }
  return shortHash({
    kind: node.kind,
    name: node.name,
    placement: node.placement,
    metadata: cleanMeta,
  });
}

function runDiagnostics(
  state: InternalAnalysisState,
  finalNodes: readonly ApplicationNode[],
  options: AnalyzeApplicationOptions,
): CompilerDiagnostic[] {
  const raw: CompilerDiagnostic[] = [];
  const nodeById = new Map(finalNodes.map((n) => [n.id, n]));
  const nodeByName = new Map<string, ApplicationNode>();
  for (const n of finalNodes) {
    if (!nodeByName.has(n.name)) nodeByName.set(n.name, n);
  }

  // ---- UIVM101: Missing entry files, syntax errors, missing projected fields, invalid relation keys, unknown refs, incompatible codecs ----
  for (const me of state.missingEntries) {
    raw.push({
      code: "UIVM101",
      severity: "error",
      confidence: "proven",
      message: `Entry module "${me.entry}" does not exist or could not be read.`,
      evidence: {
        kind: "missing-entry",
        entry: me.entry,
        filePath: me.filePath,
      },
      sourceSpan: { file: me.entry, line: 1, column: 1 },
      suggestedAction: `Check that entry file "${me.entry}" exists and pass the correct path via --entry or options.entry.`,
    });
  }

  for (const mod of state.modules.values()) {
    for (const syn of mod.syntaxErrors) {
      raw.push({
        code: "UIVM101",
        severity: "error",
        confidence: "proven",
        message: `Syntax error in "${mod.id}" at ${syn.sourceSpan.line}:${syn.sourceSpan.column}: ${syn.reason}.`,
        evidence: {
          kind: "syntax-error",
          file: mod.id,
          reason: syn.reason,
        },
        sourceSpan: syn.sourceSpan,
        suggestedAction: `Fix the syntax error (${syn.reason}) in "${mod.id}" before running static analysis.`,
      });
    }
  }

  for (const ur of state.unresolvedRefs) {
    raw.push({
      code: "UIVM101",
      severity: "error",
      confidence: "proven",
      message: `${ur.ownerKind} "${ur.ownerName}" references unknown ${ur.refKind} "${ur.refName}".`,
      evidence: {
        owner: ur.ownerName,
        ownerKind: ur.ownerKind,
        missingReference: ur.refName,
        referenceKind: ur.refKind,
      },
      sourceSpan: ur.sourceSpan,
      suggestedAction: `Import or declare ${ur.refKind} "${ur.refName}" before referencing it in "${ur.ownerName}".`,
    });
  }

  for (const fc of state.fieldChecks) {
    const label =
      fc.context === "relation"
        ? `Invalid relationship key "${fc.fieldName}" on "${fc.tableName}" in "${fc.ownerName}".`
        : fc.context === "consumer"
          ? `Consumer "${fc.ownerName}" reads unprojected field "${fc.fieldName}" from "${fc.tableName}".`
          : `Unknown field "${fc.fieldName}" referenced on table "${fc.tableName}" in "${fc.ownerName}" (${fc.context}).`;
    raw.push({
      code: "UIVM101",
      severity: "error",
      confidence: "proven",
      message: label,
      evidence: {
        owner: fc.ownerName,
        tableOrView: fc.tableName,
        field: fc.fieldName,
        context: fc.context,
      },
      sourceSpan: fc.sourceSpan,
      relatedSites: fc.relatedSpan ? [fc.relatedSpan] : undefined,
      suggestedAction:
        fc.context === "consumer"
          ? `Add "${fc.fieldName}: true" to the projection/fragment of "${fc.tableName}", or remove the read in "${fc.ownerName}".`
          : `Verify "${fc.fieldName}" exists on "${fc.tableName}" and matches its declared schema.`,
    });
  }

  // Incompatible codecs on table fields (e.g. date codec on boolean column)
  for (const node of finalNodes) {
    if (node.kind !== "table" || !node.metadata.fields) continue;
    for (const f of node.metadata.fields) {
      if (f.codec && f.type) {
        const incompatible =
          (f.codec === "date" && f.type === "boolean") ||
          (f.codec === "json" && f.type === "boolean") ||
          (f.codec === "number" && f.type === "boolean");
        if (incompatible) {
          raw.push({
            code: "UIVM101",
            severity: "error",
            confidence: "proven",
            message: `Table "${node.name}" field "${f.name}" declares incompatible codec "${f.codec}" for column type "${f.type}".`,
            evidence: { table: node.name, field: f.name, codec: f.codec, columnType: f.type },
            sourceSpan: node.sourceSpan,
            suggestedAction: `Use a codec compatible with "${f.type}" or change the underlying column type.`,
          });
        }
      }
    }
  }

  // ---- UIVM102: Form writes unpublished/read-only field, omits required context, or incomplete enum options ----
  for (const form of finalNodes) {
    if (form.kind !== "form") continue;
    const targetName = form.metadata.formTarget;
    const targetTable = targetName
      ? finalNodes.find((n) => n.kind === "table" && n.name === targetName)
      : undefined;
    if (!targetTable) continue;

    const formFields = form.metadata.formFields ?? [];
    const tableFields = new Map((targetTable.metadata.fields ?? []).map((f) => [f.name, f]));
    const publish = targetTable.metadata.publish;
    const writableAllowlist = publish
      ? new Set([...(publish.write ?? []), ...(publish.create ?? []), ...(publish.patch ?? [])])
      : undefined;

    for (const fieldName of formFields) {
      const fMeta = tableFields.get(fieldName);
      const isPrivate = fMeta?.private || publish?.private?.includes(fieldName);
      const isReadOnly = fMeta?.readOnly || publish?.readOnly?.includes(fieldName);
      const notInWritableAllowlist =
        writableAllowlist !== undefined && writableAllowlist.size > 0 && !writableAllowlist.has(fieldName);

      if (isPrivate || isReadOnly || notInWritableAllowlist) {
        raw.push({
          code: "UIVM102",
          severity: "error",
          confidence: "proven",
          message: `Form "${form.name}" writes ${isPrivate ? "private" : isReadOnly ? "read-only" : "unpublished"} field "${fieldName}" on table "${targetTable.name}".`,
          evidence: {
            form: form.name,
            table: targetTable.name,
            field: fieldName,
            reason: isPrivate ? "private" : isReadOnly ? "readOnly" : "not-published-for-write",
            allowedWriteFields: writableAllowlist ? [...writableAllowlist].sort() : undefined,
          },
          sourceSpan: form.sourceSpan,
          relatedSites: [targetTable.sourceSpan],
          suggestedAction: `Remove "${fieldName}" from form "${form.name}" or explicitly publish it for writes on "${targetTable.name}".`,
        });
      }
    }

    // Required context omitted
    const requiredContext = targetTable.metadata.requiredContext ?? [];
    const providedSet = new Set([...(form.metadata.providedContext ?? []), ...formFields]);
    for (const ctxKey of requiredContext) {
      if (!providedSet.has(ctxKey)) {
        raw.push({
          code: "UIVM102",
          severity: "error",
          confidence: "proven",
          message: `Form "${form.name}" omits required context "${ctxKey}" required by table "${targetTable.name}".`,
          evidence: {
            form: form.name,
            table: targetTable.name,
            missingContext: ctxKey,
            requiredContext,
          },
          sourceSpan: form.sourceSpan,
          relatedSites: [targetTable.sourceSpan],
          suggestedAction: `Provide "${ctxKey}" in form "${form.name}" context or fields.`,
        });
      }
    }

    // Incomplete enum options
    const formEnumOpts = form.metadata.enumOptions ?? {};
    for (const [fieldName, supplied] of Object.entries(formEnumOpts)) {
      const fMeta = tableFields.get(fieldName);
      if (!fMeta?.enumValues || fMeta.enumValues.length === 0) continue;
      const suppliedSet = new Set(supplied);
      const missingValues = fMeta.enumValues.filter((v) => !suppliedSet.has(v));
      const extraValues = supplied.filter((v) => !fMeta.enumValues!.includes(v));
      if (missingValues.length > 0 || extraValues.length > 0) {
        raw.push({
          code: "UIVM102",
          severity: "error",
          confidence: "proven",
          message: `Form "${form.name}" has incomplete enum options for "${targetTable.name}.${fieldName}" (missing: ${missingValues.join(", ") || "none"}${extraValues.length ? `; unknown: ${extraValues.join(", ")}` : ""}).`,
          evidence: {
            form: form.name,
            table: targetTable.name,
            field: fieldName,
            declaredEnum: fMeta.enumValues,
            suppliedOptions: supplied,
            missingValues,
            extraValues,
          },
          sourceSpan: form.sourceSpan,
          relatedSites: [targetTable.sourceSpan],
          suggestedAction: `Update options for "${fieldName}" in form "${form.name}" to cover all declared enum values: [${fMeta.enumValues.join(", ")}].`,
        });
      }
    }
  }

  // ---- UIVM103: Client module transitively imports server-only module OR shared module captures browser global ----
  const modList = [...state.modules.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const mod of modList) {
    if (mod.role !== "client") continue;
    // BFS over non-type-only imports to find shortest chain to any server-only specifier
    interface ChainStep {
      readonly modId: string;
      readonly chain: readonly string[];
      readonly spans: readonly SourceSpan[];
    }
    const queue: ChainStep[] = [{ modId: mod.id, chain: [mod.id], spans: [] }];
    const visited = new Set<string>([mod.id]);
    const reportedTargets = new Set<string>();

    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curMod = state.modules.get(cur.modId);
      if (!curMod) continue;

      for (const imp of curMod.imports) {
        if (imp.isTypeOnly) continue;
        if (imp.isServerOnly) {
          const fullChain = [...cur.chain, imp.specifier];
          const dedupeKey = `${mod.id}->${imp.specifier}`;
          if (!reportedTargets.has(dedupeKey)) {
            reportedTargets.add(dedupeKey);
            const allSpans = [...cur.spans, imp.sourceSpan];
            raw.push({
              code: "UIVM103",
              severity: "error",
              confidence: "proven",
              message: `Client module "${mod.id}" transitively imports server-only module "${imp.specifier}" via: ${fullChain.join(" -> ")}.`,
              evidence: {
                clientModule: mod.id,
                serverSpecifier: imp.specifier,
                importChain: fullChain,
              },
              sourceSpan: allSpans[0] ?? imp.sourceSpan,
              relatedSites: allSpans.length > 1 ? allSpans.slice(1) : undefined,
              suggestedAction: `Break the client-to-server import chain (${fullChain.join(" -> ")}) by importing public contracts or virtual:uivm/* modules instead.`,
            });
          }
          continue;
        }
        if (imp.resolvedModuleId && !visited.has(imp.resolvedModuleId)) {
          visited.add(imp.resolvedModuleId);
          queue.push({
            modId: imp.resolvedModuleId,
            chain: [...cur.chain, imp.resolvedModuleId],
            spans: [...cur.spans, imp.sourceSpan],
          });
        }
      }
    }
  }

  for (const cap of state.browserGlobalCaptures) {
    raw.push({
      code: "UIVM103",
      severity: "error",
      confidence: "inferred",
      message: `SSR-shared module "${cap.moduleId}" captures browser-only global "${cap.globalName}" without a runtime environment guard.`,
      evidence: {
        moduleId: cap.moduleId,
        browserGlobal: cap.globalName,
      },
      sourceSpan: cap.sourceSpan,
      suggestedAction: `Move "${cap.globalName}" access into a per-client factory, client-only module, or guard with typeof ${cap.globalName} !== "undefined".`,
    });
  }

  // ---- UIVM201: Client-side local filter applied AFTER server `.limit(N)` ----
  for (const node of finalNodes) {
    if (node.kind !== "derivedView" || !node.metadata.filter) continue;
    const parentName = typeof node.metadata.from === "string" ? node.metadata.from : undefined;
    if (!parentName) continue;
    const parentView = finalNodes.find((n) => n.kind === "view" && n.name === parentName);
    const hasDynamicLimit =
      parentView?.metadata.limitKind === "dynamic" || parentView?.metadata.hasDynamicLimit === true;
    if (!parentView || (parentView.metadata.limit === undefined && !hasDynamicLimit)) continue;

    const limit = parentView.metadata.limit;
    const limitLabel = limit !== undefined ? String(limit) : (parentView.metadata.dynamicLimitExpr ?? "dynamic");
    raw.push({
      code: "UIVM201",
      severity: "warn",
      confidence: "proven",
      message:
        limit !== undefined
          ? `Derived view "${node.name}" applies a client-side local filter after server view "${parentView.name}" caps results with .limit(${limit}). Matching rows beyond position ${limit} (e.g. row ${limit + 1}) will not appear in client results.`
          : `Derived view "${node.name}" applies a client-side local filter after server view "${parentView.name}" caps results with dynamic .limit(${limitLabel}). Matching rows beyond the dynamic limit will not appear in client results.`,
      evidence: {
        derivedView: node.name,
        parentView: parentView.name,
        limit: limit ?? "dynamic",
        ...(hasDynamicLimit ? { limitKind: "dynamic", dynamicLimitExpr: parentView.metadata.dynamicLimitExpr } : {}),
        orderBy: parentView.metadata.orderBy ?? [],
        localState: node.metadata.state ?? [],
        windowSemantics: true,
      },
      sourceSpan: node.sourceSpan,
      relatedSites: [parentView.sourceSpan],
      suggestedAction: `Either label the UI control "Filter loaded items" to clarify window semantics, or push supported predicates into "${parentView.name}" before .limit(${limitLabel}).`,
    });
  }

  // ---- UIVM202: Nested include projecting child columns when consumers only read `.keys().length` ----
  // Collect all include declarations across fragments and views
  const includeOwners: Array<{ readonly owner: ApplicationNode; readonly inc: IncludeMetadata }> = [];
  for (const node of finalNodes) {
    if ((node.kind === "fragment" || node.kind === "view") && node.metadata.includes) {
      for (const inc of node.metadata.includes) {
        includeOwners.push({ owner: node, inc });
      }
    }
  }

  const seen202 = new Set<string>();
  for (const { owner, inc } of includeOwners) {
    const projected = inc.projectedFields ?? [];
    const nonKeyProjected = projected.filter((f) => f !== "id" && !f.endsWith("Id"));
    if (nonKeyProjected.length === 0) continue;

    const matchingReads = state.consumerReads.filter((r) => r.targetField === inc.field);
    const countReads = matchingReads.filter((r) => r.countOnly);
    const bodyReads = matchingReads.filter((r) => !r.countOnly);

    if (countReads.length > 0 && bodyReads.length === 0) {
      const dedupeKey = `${owner.id}:${inc.field}`;
      if (seen202.has(dedupeKey)) continue;
      seen202.add(dedupeKey);
      raw.push({
        code: "UIVM202",
        severity: "warn",
        confidence: "inferred",
        message: `Nested include "${inc.field}" on "${owner.name}" projects child columns [${projected.join(", ")}], but observed consumers only read its count (.keys().length).`,
        evidence: {
          owner: owner.name,
          ownerKind: owner.kind,
          includeField: inc.field,
          childTable: inc.targetTable,
          projectedFields: projected,
          nonKeyFields: nonKeyProjected,
          countOnlyReads: countReads.length,
          nonKeyFieldReads: 0,
        },
        sourceSpan: inc.sourceSpan ?? owner.sourceSpan,
        relatedSites: countReads.map((r) => r.sourceSpan),
        suggestedAction: `Replace nested "${inc.field}" projection in list views with a server-side grouped count view or summary fragment, reserving full child columns for detail views.`,
      });
    }
  }

  // ---- UIVM203: Candidate unused route view, duplicate compatible subscriptions, or unbounded include() ----
  // 203a: Candidate unused route view declaration
  const routesByName = new Map(finalNodes.filter((n) => n.kind === "route").map((r) => [r.name, r]));
  const surfacesByName = new Map(finalNodes.filter((n) => n.kind === "surface").map((s) => [s.name, s]));

  // Map view -> all transitive views it consumes (e.g. Surface reads `filteredIssues` -> consumes `projectIssues` & `issueCommentCounts`)
  const collectConsumedViews = (startViews: readonly string[]): Set<string> => {
    const consumed = new Set<string>();
    const q = [...startViews];
    while (q.length > 0) {
      const vName = q.shift()!;
      if (consumed.has(vName)) continue;
      consumed.add(vName);
      const vn = nodeByName.get(vName);
      if (!vn) continue;
      if (typeof vn.metadata.from === "string") q.push(vn.metadata.from);
      for (const w of vn.metadata.with ?? []) q.push(w);
    }
    return consumed;
  };

  for (const route of routesByName.values()) {
    const declaredViews = route.metadata.views ?? [];
    if (declaredViews.length === 0 || !route.metadata.surface) continue;
    const warmups = new Set(route.metadata.intentionalWarmups ?? []);
    const surface = surfacesByName.get(route.metadata.surface);
    if (!surface) continue;

    // Gather views consumed by this route's surface AND any child route surfaces
    const surfaceViews: string[] = [...(surface.metadata.views ?? [])];
    const visitedRoutes = new Set<string>([route.name]);
    const collectChildSurfaceViews = (r: ApplicationNode): void => {
      for (const childId of r.metadata.children ?? []) {
        if (visitedRoutes.has(childId)) continue;
        visitedRoutes.add(childId);
        const child = routesByName.get(childId);
        if (!child) continue;
        if (child.metadata.surface) {
          const cs = surfacesByName.get(child.metadata.surface);
          if (cs?.metadata.views) surfaceViews.push(...cs.metadata.views);
        }
        collectChildSurfaceViews(child);
      }
    };
    collectChildSurfaceViews(route);

    const consumed = collectConsumedViews(surfaceViews);
    for (const vName of declaredViews) {
      if (!consumed.has(vName) && !warmups.has(vName)) {
        raw.push({
          code: "UIVM203",
          severity: "warn",
          confidence: "advisory",
          message: `Route "${route.name}" declares view "${vName}", which is not consumed by bound surface "${surface.name}" (candidate unused subscription).`,
          evidence: {
            kind: "unused-route-view",
            routeId: route.name,
            view: vName,
            surface: surface.name,
            consumedViews: [...consumed].sort(),
          },
          sourceSpan: route.sourceSpan,
          relatedSites: [surface.sourceSpan],
          suggestedAction: `Remove "${vName}" from route "${route.name}" views if unnecessary, or mark it in intentionalWarmups if deliberate.`,
        });
      }
    }
  }

  // 203b: Duplicate compatible subscriptions
  const viewSigMap = new Map<string, ApplicationNode[]>();
  for (const node of finalNodes) {
    if (node.kind !== "view") continue;
    const sig = canonicalJson({
      rootTable: node.metadata.rootTable ?? null,
      tables: node.metadata.tables ?? [],
      where: node.metadata.where ?? [],
      orderBy: node.metadata.orderBy ?? [],
      groupBy: node.metadata.groupBy ?? [],
      aggregates: node.metadata.aggregates ?? [],
      limit: node.metadata.limit ?? null,
      limitKind: node.metadata.limitKind ?? "none",
      dynamicLimitExpr: node.metadata.dynamicLimitExpr ?? null,
      params: node.metadata.params ?? {},
      selectedFields: node.metadata.selectedFields ?? [],
      selectExpressions: node.metadata.selectExpressions ?? {},
      joins: node.metadata.joinDescriptors ?? node.metadata.joins ?? [],
      includes: (node.metadata.includes ?? []).map(({ sourceSpan: _ignored, ...rest }) => rest),
    });
    const list = viewSigMap.get(sig) ?? [];
    list.push(node);
    viewSigMap.set(sig, list);
  }
  for (const group of viewSigMap.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((a, b) => {
      if (a.sourceSpan.file !== b.sourceSpan.file) return a.sourceSpan.file < b.sourceSpan.file ? -1 : 1;
      if (a.sourceSpan.line !== b.sourceSpan.line) return a.sourceSpan.line - b.sourceSpan.line;
      return a.sourceSpan.column - b.sourceSpan.column;
    });
    const first = ordered[0]!;
    for (let k = 1; k < ordered.length; k++) {
      const dup = ordered[k]!;
      raw.push({
        code: "UIVM203",
        severity: "warn",
        confidence: "inferred",
        message: `View "${dup.name}" duplicates compatible subscription shape of "${first.name}".`,
        evidence: {
          kind: "duplicate-subscription",
          view: dup.name,
          duplicateOf: first.name,
          tables: dup.metadata.tables ?? [],
        },
        sourceSpan: dup.sourceSpan,
        relatedSites: [first.sourceSpan],
        suggestedAction: `Reuse "${first.name}" (or derive from it via defineDerivedView) instead of declaring a second compatible server cut.`,
      });
    }
  }

  // 203c: Unbounded include() / includeFragment()
  const reportedUnbounded = new Set<string>();
  for (const { owner, inc } of includeOwners) {
    if (inc.limit !== undefined) continue;
    const key = `${inc.sourceSpan?.file ?? owner.moduleId}:${inc.sourceSpan?.line ?? owner.sourceSpan.line}:${inc.field}`;
    if (reportedUnbounded.has(key)) continue;
    reportedUnbounded.add(key);
    raw.push({
      code: "UIVM203",
      severity: "warn",
      confidence: "advisory",
      message: `Nested include "${inc.field}" in "${owner.name}" has no explicit limit (unbounded include).`,
      evidence: {
        kind: "unbounded-include",
        owner: owner.name,
        includeField: inc.field,
        childTable: inc.targetTable,
      },
      sourceSpan: inc.sourceSpan ?? owner.sourceSpan,
      suggestedAction: `Add an explicit limit to "${inc.field}" or paginate nested children if cardinality can grow large.`,
    });
  }

  // ---- UIVM204: Colliding persist storage keys OR unbounded append-only localTable ----
  const persistMap = new Map<string, ApplicationNode[]>();
  for (const node of finalNodes) {
    if (node.kind === "localTable" || node.kind === "localSingleton" || node.kind === "collection") {
      if (node.metadata.persist) {
        const list = persistMap.get(node.metadata.persist) ?? [];
        list.push(node);
        persistMap.set(node.metadata.persist, list);
      }
    }
    if (
      node.kind === "localTable" &&
      node.metadata.maxRows === undefined &&
      node.metadata.ttlMs === undefined
    ) {
      raw.push({
        code: "UIVM204",
        severity: "warn",
        confidence: "inferred",
        message: `Local table "${node.name}" has neither maxRows nor ttlMs and may grow without bounds.`,
        evidence: {
          kind: "unbounded-local-table",
          localTable: node.name,
        },
        sourceSpan: node.sourceSpan,
        suggestedAction: `Configure maxRows and/or ttlMs on localTable("${node.name}", { maxRows, ttlMs }) to bound client memory.`,
      });
    }
  }
  for (const [storageKey, nodesWithKey] of persistMap.entries()) {
    if (nodesWithKey.length < 2) continue;
    const first = nodesWithKey[0]!;
    for (let k = 1; k < nodesWithKey.length; k++) {
      const collision = nodesWithKey[k]!;
      raw.push({
        code: "UIVM204",
        severity: "error",
        confidence: "proven",
        message: `Persisted ${collision.kind} "${collision.name}" collides on storage key "${storageKey}" with "${first.name}".`,
        evidence: {
          kind: "persist-key-collision",
          storageKey,
          first: first.name,
          second: collision.name,
        },
        sourceSpan: collision.sourceSpan,
        relatedSites: [first.sourceSpan],
        suggestedAction: `Assign a distinct namespaced persist key to "${collision.name}" (e.g. "${storageKey}:${collision.name}").`,
      });
    }
  }

  // ---- UIVM301: Hydration/plan fingerprint mismatch OR uncleaned client.mount resource ----
  if (options.expectedFingerprints) {
    for (const [targetKey, expectedFp] of Object.entries(options.expectedFingerprints)) {
      const targetNode = nodeById.get(targetKey) ?? nodeByName.get(targetKey);
      if (targetNode && targetNode.fingerprint !== expectedFp) {
        raw.push({
          code: "UIVM301",
          severity: "error",
          confidence: "proven",
          message: `Plan/hydration fingerprint mismatch for "${targetNode.name}": expected "${expectedFp}", got "${targetNode.fingerprint}".`,
          evidence: {
            kind: "fingerprint-mismatch",
            nodeId: targetNode.id,
            name: targetNode.name,
            expectedFingerprint: expectedFp,
            actualFingerprint: targetNode.fingerprint,
          },
          sourceSpan: targetNode.sourceSpan,
          suggestedAction: `Regenerate compiled plan artifacts and reload or resync hydrated snapshots so server and browser match.`,
        });
      }
    }
  }

  for (const hc of state.hydrateChecks) {
    const matched = finalNodes.some((n) => n.fingerprint === hc.expectedFingerprint);
    if (!matched) {
      raw.push({
        code: "UIVM301",
        severity: "error",
        confidence: "proven",
        message: `Hydration call expects plan fingerprint "${hc.expectedFingerprint}" which does not match any analyzed declaration.`,
        evidence: {
          kind: "hydration-fingerprint-mismatch",
          expectedFingerprint: hc.expectedFingerprint,
        },
        sourceSpan: hc.sourceSpan,
        suggestedAction: `Update hydrated plan fingerprint or regenerate client/server artifacts from the same application graph.`,
      });
    }
  }

  for (const uc of state.uncleanedCalls) {
    raw.push({
      code: "UIVM301",
      severity: "warn",
      confidence: "inferred",
      message: `Resource call "${uc.callee}(...)" in "${uc.moduleId}" does not dispose or return its handle (potential retained listener leak).`,
      evidence: {
        kind: "uncleaned-resource",
        callee: uc.callee,
        moduleId: uc.moduleId,
      },
      sourceSpan: uc.sourceSpan,
      suggestedAction: `Capture the returned handle from "${uc.callee}(...)" and call handle.dispose() during cleanup (or register with onCleanup).`,
    });
  }

  // ---- Apply Inline Suppressions, Programmatic Suppressions & Severity Overrides ----
  const allInlineSuppressions: ParsedSuppression[] = [];
  for (const mod of state.modules.values()) {
    allInlineSuppressions.push(...mod.suppressions);
  }

  const out: CompilerDiagnostic[] = [];
  for (const diag of raw) {
    const override = options.diagnostics?.[diag.code];
    if (override === "off") continue;
    const effectiveSeverity: EmittedDiagnosticSeverity =
      override === "info" || override === "warn" || override === "error" ? override : diag.severity;

    // Check inline suppression scoped strictly to its exact target line and code
    let suppressionReason: string | undefined;
    const inlineMatch = allInlineSuppressions.find(
      (s) =>
        s.code === diag.code &&
        s.file === diag.sourceSpan.file &&
        s.targetLine === diag.sourceSpan.line,
    );
    if (inlineMatch) {
      suppressionReason = inlineMatch.reason;
    } else if (options.suppressions) {
      const progMatch = options.suppressions.find(
        (s) =>
          s.code === diag.code &&
          (s.file === undefined || toPosixPath(s.file) === diag.sourceSpan.file) &&
          (s.line === undefined || s.line === diag.sourceSpan.line),
      );
      if (progMatch) suppressionReason = progMatch.reason;
    }

    out.push({
      ...diag,
      severity: effectiveSeverity,
      suppressed: suppressionReason !== undefined ? true : undefined,
      suppressionReason,
    });
  }

  // Deterministic sort by code -> file -> line -> column -> message
  out.sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.sourceSpan.file !== b.sourceSpan.file) return a.sourceSpan.file < b.sourceSpan.file ? -1 : 1;
    if (a.sourceSpan.line !== b.sourceSpan.line) return a.sourceSpan.line - b.sourceSpan.line;
    if (a.sourceSpan.column !== b.sourceSpan.column) return a.sourceSpan.column - b.sourceSpan.column;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });

  return out;
}

// ============================================================================
// Public API 1: analyzeApplication
// ============================================================================

export function analyzeApplication(options: AnalyzeApplicationOptions): ApplicationGraph {
  const fsAdapter = createFileSystemAdapter(options);
  const entryList = (Array.isArray(options.entry) ? [...options.entry] : [options.entry]).sort();
  const resolvedEntries = entryList.map((e) => fsAdapter.resolveEntry(e));

  const parsedModules = new Map<string, ParsedModuleInfo>();
  const missingEntries: Array<{ readonly entry: string; readonly filePath: string }> = [];
  const entryPathSet = new Set(resolvedEntries);
  const entryLabelByPath = new Map<string, string>();
  for (let idx = 0; idx < entryList.length; idx++) {
    entryLabelByPath.set(resolvedEntries[idx]!, toPosixPath(entryList[idx]!));
  }
  const queue: string[] = [...resolvedEntries];
  const visitedPaths = new Set<string>();

  // Phase 1: Crawl static ES imports/exports deterministically
  while (queue.length > 0) {
    queue.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const currentPath = queue.shift()!;
    if (visitedPaths.has(currentPath)) continue;
    visitedPaths.add(currentPath);

    const source = fsAdapter.read(currentPath);
    if (source === undefined) {
      if (entryPathSet.has(currentPath)) {
        missingEntries.push({
          entry: entryLabelByPath.get(currentPath) ?? fsAdapter.toModuleId(currentPath),
          filePath: toPosixPath(currentPath),
        });
      }
      continue;
    }

    const moduleId = fsAdapter.toModuleId(currentPath);
    const { tokens, suppressions, lineStarts, syntaxErrors } = tokenizeSource(source, moduleId);
    const { imports, exports, importMap, localExportAliases, reExportMap, starReExports } =
      parseModuleImportsAndExports(tokens, moduleId, currentPath, fsAdapter);
    const declarations = parseTopLevelDeclarations(tokens);
    const serverOnlyImports = uniqueSorted(
      imports.filter((imp) => !imp.isTypeOnly && imp.isServerOnly).map((imp) => imp.specifier),
    );
    const role = classifyModuleRole(moduleId, imports, source);

    const constStringArrays = new Map<string, readonly string[]>();
    for (const [name, decl] of declarations.entries()) {
      const arr = extractStringArray(tokens, decl.start, decl.end);
      if (arr && arr.length > 0) {
        constStringArrays.set(name, arr);
      }
    }

    const modInfo: ParsedModuleInfo = {
      id: moduleId,
      filePath: toPosixPath(currentPath),
      source,
      tokens,
      lineStarts,
      suppressions,
      syntaxErrors,
      imports,
      exports,
      role,
      serverOnlyImports,
      constStringArrays,
      drizzleTables: new Map(),
      declarations,
      importMap,
      localExportAliases,
      reExportMap,
      starReExports,
    };
    parsedModules.set(moduleId, modInfo);

    // Enqueue resolved local imports
    for (const imp of imports) {
      if (!imp.resolvedModuleId) continue;
      const targetPath = fsAdapter.resolveImport(currentPath, imp.specifier);
      if (targetPath && !visitedPaths.has(targetPath)) {
        queue.push(targetPath);
      }
    }
  }

  // Phase 2: Extract Drizzle table schemas (with cross-module const array resolution)
  for (const mod of parsedModules.values()) {
    const resolveArr = (name: string) => resolveConstArrayAcrossModules(mod, name, parsedModules);
    for (const [localName, decl] of mod.declarations.entries()) {
      const dz = extractDrizzleTable(mod.tokens, decl.start, decl.end, mod.id, resolveArr);
      if (dz) {
        mod.drizzleTables.set(localName, dz);
      }
    }
  }

  // Phase 3: Extract UIVM declarations across all modules in sorted order
  const state: InternalAnalysisState = {
    modules: parsedModules,
    nodes: [],
    nodesBySymbol: new Map(),
    nodesById: new Map(),
    nodesByName: new Map(),
    edges: [],
    diagnostics: [],
    consumerReads: [],
    uncleanedCalls: [],
    hydrateChecks: [],
    browserGlobalCaptures: [],
    unresolvedRefs: [],
    fieldChecks: [],
    routeSurfaceBindings: new Map(),
    missingEntries,
  };

  const sortedModIds = [...parsedModules.keys()].sort();
  for (const modId of sortedModIds) {
    extractModuleDeclarations(state, parsedModules.get(modId)!, options);
  }

  // Phase 4: Link symbols, fragments, views, routes, surfaces, forms
  linkGraphAndComputeMetadata(state);

  // Phase 5: Strip internal `_` metadata keys & compute stable fingerprints
  const finalNodes: ApplicationNode[] = state.nodes
    .map((n): ApplicationNode => {
      const cleanMeta: Record<string, unknown> = {};
      for (const key of Object.keys(n.metadata).sort()) {
        if (!key.startsWith("_") && n.metadata[key] !== undefined) {
          cleanMeta[key] = n.metadata[key];
        }
      }
      return {
        id: n.id,
        fingerprint: computeNodeFingerprint(n),
        kind: n.kind,
        name: n.name,
        exportName: n.exportName,
        moduleId: n.moduleId,
        sourceSpan: n.sourceSpan,
        placement: n.placement,
        metadata: cleanMeta as NodeMetadata,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const finalModules: ApplicationModule[] = sortedModIds.map((id) => {
    const m = parsedModules.get(id)!;
    return {
      id: m.id,
      filePath: m.filePath,
      fingerprint: shortHash(m.source),
      role: m.role,
      imports: [...m.imports].sort((a, b) =>
        a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : a.sourceSpan.line - b.sourceSpan.line,
      ),
      exports: m.exports,
      serverOnlyImports: m.serverOnlyImports,
    };
  });

  const finalEdges: ApplicationEdge[] = [...state.edges].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  // Phase 6: Run structured diagnostics
  const diagnostics = runDiagnostics(state, finalNodes, options);

  // Phase 7: Compute deterministic graph fingerprint (SHA-256 over normalized declarations)
  const graphFingerprint = sha256(
    canonicalJson({
      version: COMPILER_PROTOCOL_VERSION,
      nodes: finalNodes.map((n) => ({
        id: n.id,
        kind: n.kind,
        name: n.name,
        placement: n.placement,
        fingerprint: n.fingerprint,
      })),
      edges: finalEdges.map((e) => ({ kind: e.kind, from: e.from, to: e.to, label: e.label })),
    }),
  );

  return {
    version: COMPILER_PROTOCOL_VERSION,
    entry: fsAdapter.toModuleId(resolvedEntries[0] ?? entryList[0] ?? ""),
    rootDir: fsAdapter.rootDir,
    fingerprint: graphFingerprint,
    modules: finalModules,
    nodes: finalNodes,
    edges: finalEdges,
    diagnostics,
  };
}

// ============================================================================
// Public API 2: explainView & explainRoute
// ============================================================================

export function explainView(graph: ApplicationGraph, viewName: string): ViewExplanation {
  const node = graph.nodes.find(
    (n) =>
      (n.kind === "view" || n.kind === "derivedView" || n.kind === "derivedValue") &&
      (n.name === viewName || n.exportName === viewName || n.id === viewName),
  );
  if (!node) {
    const available = graph.nodes
      .filter((n) => n.kind === "view" || n.kind === "derivedView" || n.kind === "derivedValue")
      .map((n) => n.name);
    throw new Error(`Unknown view "${viewName}". Available views: ${available.join(", ") || "(none)"}`);
  }

  const stages: ExecutionStage[] = [];
  const parentViews: string[] = [];
  const tables = new Set<string>(node.metadata.tables ?? []);
  const localState = new Set<string>(node.metadata.state ?? []);
  const includes: IncludeMetadata[] = [...(node.metadata.includes ?? [])];
  const projectedFields = new Set<string>(node.metadata.selectedFields ?? []);
  const paramMap = new Map<string, string>();
  const relatedNodeNames = new Set<string>([node.name]);

  // Walk ancestor views in upstream-first order
  const chain: ApplicationNode[] = [];
  const seenChain = new Set<string>();
  let cursor: ApplicationNode | undefined = node;
  while (cursor && !seenChain.has(cursor.id)) {
    seenChain.add(cursor.id);
    chain.unshift(cursor);
    if (typeof cursor.metadata.from === "string") {
      const parentName: string = cursor.metadata.from;
      const parent: ApplicationNode | undefined = graph.nodes.find(
        (n) => (n.kind === "view" || n.kind === "derivedView") && n.name === parentName,
      );
      if (parent) {
        parentViews.push(parent.name);
        relatedNodeNames.add(parent.name);
      }
      cursor = parent;
    } else {
      cursor = undefined;
    }
  }

  let orderIdx = 1;
  for (const step of chain) {
    for (const t of step.metadata.tables ?? []) tables.add(t);
    for (const s of step.metadata.state ?? []) localState.add(s);
    for (const f of step.metadata.selectedFields ?? []) projectedFields.add(f);
    if (step.metadata.params) {
      for (const [k, v] of Object.entries(step.metadata.params)) {
        paramMap.set(k, v);
      }
    }

    if (step.kind === "view") {
      const isClientOnly = step.placement === "client";
      if (step.metadata.where && step.metadata.where.length > 0) {
        stages.push({
          order: orderIdx++,
          stage: "server-predicate",
          placement: isClientOnly ? "client" : "server",
          detail: `Filter rows with ${step.metadata.where.join(" && ")}`,
          sourceView: step.name,
        });
      }
      if (step.metadata.joins && step.metadata.joins.length > 0) {
        stages.push({
          order: orderIdx++,
          stage: step.placement === "hybrid" || isClientOnly ? "client-join" : "server-join",
          placement: step.placement === "hybrid" || isClientOnly ? "client" : "server",
          detail: `Join sources: ${step.metadata.joins.join(", ")}`,
          sourceView: step.name,
        });
      }
      if (
        (step.metadata.groupBy && step.metadata.groupBy.length > 0) ||
        (step.metadata.aggregates && step.metadata.aggregates.length > 0)
      ) {
        stages.push({
          order: orderIdx++,
          stage: "server-aggregate",
          placement: isClientOnly ? "client" : "server",
          detail: `Group by [${(step.metadata.groupBy ?? []).join(", ")}] computing [${(step.metadata.aggregates ?? []).join(", ")}]`,
          groupBy: step.metadata.groupBy,
          aggregates: step.metadata.aggregates,
          sourceView: step.name,
        });
      }
      if (step.metadata.includes && step.metadata.includes.length > 0) {
        for (const inc of step.metadata.includes) {
          if (!includes.some((x) => x.field === inc.field && x.fragment === inc.fragment)) {
            includes.push(inc);
          }
          stages.push({
            order: orderIdx++,
            stage: "server-include",
            placement: isClientOnly ? "client" : "server",
            detail: `Include relation "${inc.field}" (${inc.projectedFields?.join(", ") || "*"})`,
            fields: inc.projectedFields,
            limit: inc.limit,
            sourceView: step.name,
          });
        }
      }
      if (
        (step.metadata.orderBy && step.metadata.orderBy.length > 0) ||
        step.metadata.limit !== undefined ||
        step.metadata.limitKind === "dynamic" ||
        step.metadata.hasDynamicLimit === true
      ) {
        const dynLim = step.metadata.limitKind === "dynamic" || step.metadata.hasDynamicLimit === true;
        stages.push({
          order: orderIdx++,
          stage: "server-order-limit",
          placement: isClientOnly ? "client" : "server",
          detail: `${step.metadata.orderBy?.length ? `Order by ${step.metadata.orderBy.join(", ")}` : "Ordered"}${
            step.metadata.limit !== undefined
              ? ` with limit(${step.metadata.limit})`
              : dynLim
                ? ` with dynamic limit(${step.metadata.dynamicLimitExpr ?? "dynamic"})`
                : ""
          }`,
          orderBy: step.metadata.orderBy,
          limit: step.metadata.limit,
          sourceView: step.name,
        });
      }
    } else if (step.kind === "derivedView") {
      if (step.metadata.filter) {
        stages.push({
          order: orderIdx++,
          stage: "client-filter",
          placement: "client",
          detail: `Apply client-side local filter${step.metadata.state?.length ? ` using state [${step.metadata.state.join(", ")}]` : ""}`,
          sourceView: step.name,
        });
      }
      if (step.metadata.map || (step.metadata.with && step.metadata.with.length > 0)) {
        stages.push({
          order: orderIdx++,
          stage: "client-map",
          placement: "client",
          detail: `Client enrichment/projection${step.metadata.with?.length ? ` with [${step.metadata.with.join(", ")}]` : ""}`,
          sourceView: step.name,
        });
      }
    } else if (step.kind === "derivedValue") {
      stages.push({
        order: orderIdx++,
        stage: "client-map",
        placement: "client",
        detail: `Compute derived scalar from [${(Array.isArray(step.metadata.from) ? step.metadata.from : []).join(", ")}]`,
        sourceView: step.name,
      });
    }
  }

  // Find consumers (surfaces, derivedViews, derivedValues, routes referencing this view)
  const consumers: ViewExplanation["consumers"][number][] = [];
  for (const edge of graph.edges) {
    if (edge.to === node.id && (edge.kind === "reads" || edge.kind === "route-owns")) {
      const src = graph.nodes.find((n) => n.id === edge.from);
      if (src) {
        consumers.push({
          id: src.id,
          name: src.name,
          kind: src.kind,
          sourceSpan: src.sourceSpan,
        });
      }
    }
  }
  consumers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  stages.push({
    order: orderIdx++,
    stage: "dom-list",
    placement: "dom",
    detail:
      consumers.length > 0
        ? `Keyed DOM rendering via [${consumers.map((c) => c.name).join(", ")}]`
        : `Keyed DOM / subscriber consumption for "${node.name}"`,
    sourceView: node.name,
  });

  // Match parameters to route `:param` segments
  const routes = graph.nodes.filter((n) => n.kind === "route");
  const parameterSources = [...paramMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([paramName, paramType]) => {
      const suppliedBy: string[] = [];
      for (const r of routes) {
        const p = r.metadata.path ?? "";
        if (p.includes(`:${paramName}`)) {
          suppliedBy.push(`route:${r.name} (${p})`);
        }
      }
      return {
        param: paramName,
        type: paramType,
        suppliedBy: uniqueSorted(suppliedBy),
      };
    });

  // Placement summary
  const hasServerStage = stages.some((s) => s.placement === "server");
  const hasClientStage = stages.some((s) => s.placement === "client");
  const placement: "server" | "client" | "hybrid" =
    hasServerStage && hasClientStage ? "hybrid" : hasServerStage ? "server" : "client";

  // Related diagnostics
  const relatedDiags = graph.diagnostics.filter((d) => {
    const ev = d.evidence;
    return (
      relatedNodeNames.has(String(ev.derivedView ?? "")) ||
      relatedNodeNames.has(String(ev.parentView ?? "")) ||
      relatedNodeNames.has(String(ev.view ?? "")) ||
      relatedNodeNames.has(String(ev.owner ?? "")) ||
      relatedNodeNames.has(String(ev.name ?? "")) ||
      d.sourceSpan.file === node.sourceSpan.file && d.sourceSpan.line === node.sourceSpan.line
    );
  });

  return {
    version: COMPILER_PROTOCOL_VERSION,
    viewId: node.id,
    name: node.name,
    kind: node.kind as "view" | "derivedView" | "derivedValue",
    fingerprint: node.fingerprint,
    placement,
    sourceSpan: node.sourceSpan,
    stages,
    tables: uniqueSorted(tables),
    parentViews: uniqueSorted(parentViews),
    parameterSources,
    localState: uniqueSorted(localState),
    projectedFields: uniqueSorted(projectedFields),
    includes,
    consumers,
    diagnostics: relatedDiags,
  };
}

export function explainRoute(graph: ApplicationGraph, routeId: string): RouteExplanation {
  const routes = graph.nodes.filter((n) => n.kind === "route");
  const route = routes.find(
    (r) => r.name === routeId || r.id === routeId || r.id === `route:${routeId}`,
  );
  if (!route) {
    throw new Error(
      `Unknown route "${routeId}". Available routes: ${routes.map((r) => r.name).join(", ") || "(none)"}`,
    );
  }

  const routeByName = new Map(routes.map((r) => [r.name, r]));
  const chain: ApplicationNode[] = [];
  const seen = new Set<string>();
  let cur: ApplicationNode | undefined = route;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.metadata.parentRouteId ? routeByName.get(cur.metadata.parentRouteId) : undefined;
  }

  const fullPath =
    "/" +
    chain
      .map((r) => (r.metadata.path ?? "").replace(/^\/+|\/+$/g, ""))
      .filter((seg) => seg.length > 0)
      .join("/");

  const params = uniqueSorted(
    [...fullPath.matchAll(/:([A-Za-z_]\w*)/g)].map((m) => m[1]!),
  );

  const routers = graph.nodes.filter((n) => n.kind === "router");
  const globalViews = routers.flatMap((rt) => rt.metadata.globalViews ?? []);
  const directViews = uniqueSorted(route.metadata.views ?? []);
  const ancestorViews = chain.slice(0, -1).flatMap((r) => r.metadata.views ?? []);
  const inheritedViews = uniqueSorted([...ancestorViews, ...globalViews]);
  const viewsOwned = uniqueSorted([...directViews, ...inheritedViews]);

  const layoutChain = chain.map((r) => ({
    routeId: r.name,
    path: r.metadata.path ?? "",
    surface: r.metadata.surface,
    views: uniqueSorted(r.metadata.views ?? []),
  }));

  // Candidate unused views from UIVM203 diagnostics + static check
  const routeDiags = graph.diagnostics.filter(
    (d) =>
      d.evidence.routeId === route.name ||
      (d.sourceSpan.file === route.sourceSpan.file && d.sourceSpan.line === route.sourceSpan.line),
  );
  const candidateUnusedViews = uniqueSorted(
    routeDiags
      .filter((d) => d.code === "UIVM203" && d.evidence.kind === "unused-route-view")
      .map((d) => String(d.evidence.view ?? ""))
      .filter(Boolean),
  );

  // Compute chunks & module dependencies for this route
  const chunkModules = new Set<string>([route.moduleId]);
  const depNodes = new Set<string>();
  for (const r of chain) {
    chunkModules.add(r.moduleId);
    if (r.metadata.surface) {
      const sNode = graph.nodes.find((n) => n.kind === "surface" && n.name === r.metadata.surface);
      if (sNode) {
        chunkModules.add(sNode.moduleId);
        depNodes.add(sNode.id);
      }
    }
  }
  for (const vName of viewsOwned) {
    const vNode = graph.nodes.find(
      (n) => (n.kind === "view" || n.kind === "derivedView") && n.name === vName,
    );
    if (vNode) {
      chunkModules.add(vNode.moduleId);
      depNodes.add(vNode.id);
    }
  }

  return {
    version: COMPILER_PROTOCOL_VERSION,
    routeId: route.name,
    fullPath: fullPath || "/",
    sourceSpan: route.sourceSpan,
    layoutChain,
    params,
    directViews,
    inheritedViews,
    viewsOwned,
    candidateUnusedViews,
    chunks: uniqueSorted(chunkModules),
    dependencies: uniqueSorted(depNodes),
    diagnostics: routeDiags,
  };
}

// ============================================================================
// Public API 3: diffGraphs (PR Plan Diff)
// ============================================================================

export function diffGraphs(before: ApplicationGraph, after: ApplicationGraph): GraphDiff {
  const beforeById = new Map(before.nodes.map((n) => [n.id, n]));
  const afterById = new Map(after.nodes.map((n) => [n.id, n]));

  // Also index views/derivedViews by name so transitions between `view` (server) <-> `derivedView` (client) are tracked!
  const isViewKind = (k: ApplicationNodeKind): boolean =>
    k === "view" || k === "derivedView" || k === "derivedValue";
  const beforeViewsByName = new Map(before.nodes.filter((n) => isViewKind(n.kind)).map((n) => [n.name, n]));
  const afterViewsByName = new Map(after.nodes.filter((n) => isViewKind(n.kind)).map((n) => [n.name, n]));

  const addedViews: string[] = [];
  const removedViews: string[] = [];
  const changedViews: GraphDiff["changedViews"][number][] = [];
  const placementShifts: PlacementShift[] = [];
  const expandedProjections: ProjectionChange[] = [];
  const narrowedProjections: ProjectionChange[] = [];
  const breakingChanges: BreakingFingerprintChange[] = [];

  for (const [name, afterV] of afterViewsByName.entries()) {
    const beforeV = beforeViewsByName.get(name);
    if (!beforeV) {
      addedViews.push(name);
      continue;
    }
    const changes: string[] = [];
    const beforePlace = beforeV.placement ?? "server";
    const afterPlace = afterV.placement ?? "server";
    if (beforePlace !== afterPlace) {
      placementShifts.push({
        nodeId: afterV.id,
        name,
        from: beforePlace,
        to: afterPlace,
      });
      changes.push(`placement: ${beforePlace} -> ${afterPlace}`);
    }

    if (
      beforeV.metadata.limit !== afterV.metadata.limit ||
      beforeV.metadata.limitKind !== afterV.metadata.limitKind ||
      beforeV.metadata.dynamicLimitExpr !== afterV.metadata.dynamicLimitExpr
    ) {
      const beforeLim =
        beforeV.metadata.limit !== undefined
          ? String(beforeV.metadata.limit)
          : beforeV.metadata.limitKind === "dynamic"
            ? `dynamic(${beforeV.metadata.dynamicLimitExpr ?? "?"})`
            : "none";
      const afterLim =
        afterV.metadata.limit !== undefined
          ? String(afterV.metadata.limit)
          : afterV.metadata.limitKind === "dynamic"
            ? `dynamic(${afterV.metadata.dynamicLimitExpr ?? "?"})`
            : "none";
      changes.push(`limit: ${beforeLim} -> ${afterLim}`);
    }
    if (canonicalJson(beforeV.metadata.where ?? []) !== canonicalJson(afterV.metadata.where ?? [])) {
      changes.push("where changed");
    }
    if (canonicalJson(beforeV.metadata.orderBy ?? []) !== canonicalJson(afterV.metadata.orderBy ?? [])) {
      changes.push("orderBy changed");
    }
    if (canonicalJson(beforeV.metadata.params ?? {}) !== canonicalJson(afterV.metadata.params ?? {})) {
      changes.push("params changed");
    }
    if (
      canonicalJson(beforeV.metadata.selectExpressions ?? {}) !==
      canonicalJson(afterV.metadata.selectExpressions ?? {})
    ) {
      changes.push("projection expressions changed");
    }
    if (
      canonicalJson(beforeV.metadata.joinDescriptors ?? beforeV.metadata.joins ?? []) !==
      canonicalJson(afterV.metadata.joinDescriptors ?? afterV.metadata.joins ?? [])
    ) {
      changes.push("joins changed");
    }

    const beforeFields = new Set(beforeV.metadata.selectedFields ?? []);
    const afterFields = new Set(afterV.metadata.selectedFields ?? []);
    const addedFields = [...afterFields].filter((f) => !beforeFields.has(f)).sort();
    const removedFields = [...beforeFields].filter((f) => !afterFields.has(f)).sort();

    const beforeInc = new Set((beforeV.metadata.includes ?? []).map((i) => i.field));
    const afterInc = new Set((afterV.metadata.includes ?? []).map((i) => i.field));
    const addedIncludes = [...afterInc].filter((f) => !beforeInc.has(f)).sort();
    const removedIncludes = [...beforeInc].filter((f) => !afterInc.has(f)).sort();

    if (addedFields.length > 0 || addedIncludes.length > 0) {
      expandedProjections.push({
        nodeId: afterV.id,
        name,
        addedFields,
        removedFields,
        addedIncludes,
        removedIncludes,
      });
      changes.push(
        `projection expanded (+fields: [${addedFields.join(", ")}], +includes: [${addedIncludes.join(", ")}])`,
      );
    }
    if (removedFields.length > 0 || removedIncludes.length > 0) {
      narrowedProjections.push({
        nodeId: afterV.id,
        name,
        addedFields,
        removedFields,
        addedIncludes,
        removedIncludes,
      });
      changes.push(
        `projection narrowed (-fields: [${removedFields.join(", ")}], -includes: [${removedIncludes.join(", ")}])`,
      );
    }

    if (beforeV.fingerprint !== afterV.fingerprint || changes.length > 0) {
      changedViews.push({
        id: afterV.id,
        name,
        beforeFingerprint: beforeV.fingerprint,
        afterFingerprint: afterV.fingerprint,
        changes: changes.length > 0 ? changes : ["fingerprint changed"],
      });
      if (
        beforePlace !== afterPlace ||
        removedFields.length > 0 ||
        canonicalJson(beforeV.metadata.params ?? {}) !== canonicalJson(afterV.metadata.params ?? {}) ||
        beforeV.metadata.limit !== afterV.metadata.limit ||
        beforeV.metadata.limitKind !== afterV.metadata.limitKind ||
        beforeV.metadata.dynamicLimitExpr !== afterV.metadata.dynamicLimitExpr
      ) {
        breakingChanges.push({
          nodeId: afterV.id,
          kind: afterV.kind,
          name,
          beforeFingerprint: beforeV.fingerprint,
          afterFingerprint: afterV.fingerprint,
          reasons: changes.length > 0 ? changes : ["plan fingerprint changed"],
        });
      }
    }
  }

  for (const name of beforeViewsByName.keys()) {
    if (!afterViewsByName.has(name)) {
      removedViews.push(name);
    }
  }

  // Also check fragment projection changes and table/action/route breaking fingerprint changes
  for (const [id, afterNode] of afterById.entries()) {
    if (isViewKind(afterNode.kind)) continue;
    const beforeNode = beforeById.get(id);
    if (!beforeNode) continue;

    if (afterNode.kind === "fragment") {
      const bf = new Set(beforeNode.metadata.selectedFields ?? []);
      const af = new Set(afterNode.metadata.selectedFields ?? []);
      const addedFields = [...af].filter((f) => !bf.has(f)).sort();
      const removedFields = [...bf].filter((f) => !af.has(f)).sort();
      const bi = new Set((beforeNode.metadata.includes ?? []).map((i) => i.field));
      const ai = new Set((afterNode.metadata.includes ?? []).map((i) => i.field));
      const addedIncludes = [...ai].filter((f) => !bi.has(f)).sort();
      const removedIncludes = [...bi].filter((f) => !ai.has(f)).sort();
      if (addedFields.length > 0 || addedIncludes.length > 0) {
        expandedProjections.push({
          nodeId: afterNode.id,
          name: afterNode.name,
          addedFields,
          removedFields,
          addedIncludes,
          removedIncludes,
        });
      }
      if (removedFields.length > 0 || removedIncludes.length > 0) {
        narrowedProjections.push({
          nodeId: afterNode.id,
          name: afterNode.name,
          addedFields,
          removedFields,
          addedIncludes,
          removedIncludes,
        });
      }
    }

    if (
      beforeNode.fingerprint !== afterNode.fingerprint &&
      (afterNode.kind === "table" || afterNode.kind === "action" || afterNode.kind === "route")
    ) {
      breakingChanges.push({
        nodeId: afterNode.id,
        kind: afterNode.kind,
        name: afterNode.name,
        beforeFingerprint: beforeNode.fingerprint,
        afterFingerprint: afterNode.fingerprint,
        reasons: [`${afterNode.kind} contract fingerprint changed`],
      });
    }
  }

  // Diff diagnostics
  const diagKey = (d: CompilerDiagnostic): string =>
    `${d.code}|${d.sourceSpan.file}|${d.message}`;
  const beforeDiagKeys = new Set(before.diagnostics.filter((d) => !d.suppressed).map(diagKey));
  const afterDiagKeys = new Set(after.diagnostics.filter((d) => !d.suppressed).map(diagKey));
  const newDiagnostics = after.diagnostics.filter((d) => !d.suppressed && !beforeDiagKeys.has(diagKey(d)));
  const resolvedDiagnostics = before.diagnostics.filter((d) => !d.suppressed && !afterDiagKeys.has(diagKey(d)));

  return {
    version: COMPILER_PROTOCOL_VERSION,
    beforeFingerprint: before.fingerprint,
    afterFingerprint: after.fingerprint,
    changed: before.fingerprint !== after.fingerprint,
    addedViews: addedViews.sort(),
    removedViews: removedViews.sort(),
    changedViews: changedViews.sort((a, b) => (a.name < b.name ? -1 : 1)),
    placementShifts: placementShifts.sort((a, b) => (a.name < b.name ? -1 : 1)),
    expandedProjections: expandedProjections.sort((a, b) => (a.name < b.name ? -1 : 1)),
    narrowedProjections: narrowedProjections.sort((a, b) => (a.name < b.name ? -1 : 1)),
    newDiagnostics,
    resolvedDiagnostics,
    breakingChanges: breakingChanges.sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1)),
  };
}

// ============================================================================
// Public API 4: Deterministic Target Compiler (compileApplication)
// ============================================================================

function isFieldNameClientVisible(
  fieldName: string,
  field: FieldMetadata | undefined,
  publish?: PublishMetadata,
): boolean {
  if (field?.private || field?.publish === "private") return false;
  if (publish?.private?.includes(fieldName)) return false;
  if (publish?.read && publish.read.length > 0 && !publish.read.includes(fieldName)) {
    return false;
  }
  return true;
}

function isFieldClientVisible(field: FieldMetadata, publish?: PublishMetadata): boolean {
  return isFieldNameClientVisible(field.name, field, publish);
}

function buildVirtualModule(
  name: VirtualModuleName,
  code: string,
  dts: string,
): CompiledVirtualModule {
  const virtualId = `virtual:uivm/${name}` as const;
  return {
    virtualId,
    code,
    dts,
    fingerprint: shortHash({ virtualId, code, dts }),
  };
}

export function compileApplication(
  graph: ApplicationGraph,
  options: CompileApplicationOptions,
): CompiledApplication {
  const isClient = options.target === "client";
  const sortedNodes = [...graph.nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const tables = sortedNodes.filter(
    (n) => n.kind === "table" || n.kind === "localTable" || n.kind === "localSingleton" || n.kind === "collection",
  );
  const forms = sortedNodes.filter((n) => n.kind === "form");
  const views = sortedNodes.filter(
    (n) => n.kind === "view" || n.kind === "derivedView" || n.kind === "derivedValue",
  );
  const routes = sortedNodes.filter((n) => n.kind === "route");

  // 1. virtual:uivm/schema
  const schemaEntries: Record<string, unknown> = {};
  for (const tbl of tables) {
    const allFields = [...(tbl.metadata.fields ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));
    const visibleFields = isClient
      ? allFields.filter((f) => isFieldClientVisible(f, tbl.metadata.publish))
      : allFields;

    const fieldMap: Record<string, unknown> = {};
    for (const f of visibleFields) {
      fieldMap[f.name] = canonicalize({
        type: f.type ?? "unknown",
        nullable: f.nullable ?? false,
        primaryKey: f.primaryKey || undefined,
        enumValues: f.enumValues ? [...f.enumValues] : undefined,
        readOnly: f.readOnly || undefined,
        codec: f.codec,
        ...(isClient ? {} : { private: f.private || undefined, references: f.references }),
      });
    }

    schemaEntries[tbl.name] = canonicalize({
      id: tbl.id,
      kind: tbl.kind,
      key: tbl.metadata.key,
      fingerprint: tbl.fingerprint,
      persist: tbl.metadata.persist,
      broadcast: tbl.metadata.broadcast,
      maxRows: tbl.metadata.maxRows,
      fields: fieldMap,
      ...(isClient ? {} : { sourceTable: tbl.metadata.sourceTable, publish: tbl.metadata.publish }),
    });
  }
  const schemaCode = [
    `// Generated by @doeixd/uivm/compiler (target=${options.target}, version=${COMPILER_PROTOCOL_VERSION})`,
    `export const target = ${JSON.stringify(options.target)} as const;`,
    `export const graphFingerprint = ${JSON.stringify(graph.fingerprint)} as const;`,
    `export const schema = ${JSON.stringify(canonicalize(schemaEntries), null, 2)} as const;`,
    "",
  ].join("\n");
  const schemaDts = [
    `export declare const target: ${JSON.stringify(options.target)};`,
    `export declare const graphFingerprint: string;`,
    `export declare const schema: Readonly<Record<string, unknown>>;`,
    "",
  ].join("\n");

  // 2. virtual:uivm/forms
  const formsEntries: Record<string, unknown> = {};
  for (const form of forms) {
    const targetTbl = tables.find((t) => t.kind === "table" && t.name === form.metadata.formTarget);
    const tblFields = new Map((targetTbl?.metadata.fields ?? []).map((f) => [f.name, f]));
    const allowedFields = (form.metadata.formFields ?? [])
      .filter((fn) => {
        if (!isClient) return true;
        return isFieldNameClientVisible(fn, tblFields.get(fn), targetTbl?.metadata.publish);
      })
      .sort();

    let filteredEnumOptions = form.metadata.enumOptions;
    if (isClient && filteredEnumOptions) {
      const nextOpts: Record<string, readonly string[]> = {};
      for (const [k, vals] of Object.entries(filteredEnumOptions)) {
        if (isFieldNameClientVisible(k, tblFields.get(k), targetTbl?.metadata.publish)) {
          nextOpts[k] = vals;
        }
      }
      filteredEnumOptions = Object.keys(nextOpts).length > 0 ? nextOpts : undefined;
    }

    formsEntries[form.name] = canonicalize({
      id: form.id,
      name: form.name,
      target: form.metadata.formTarget,
      fingerprint: form.fingerprint,
      fields: allowedFields,
      enumOptions: filteredEnumOptions,
      providedContext: form.metadata.providedContext ? [...form.metadata.providedContext].sort() : undefined,
    });
  }
  const formsCode = [
    `// Generated by @doeixd/uivm/compiler (target=${options.target}, version=${COMPILER_PROTOCOL_VERSION})`,
    `export const forms = ${JSON.stringify(canonicalize(formsEntries), null, 2)} as const;`,
    "",
  ].join("\n");
  const formsDts = `export declare const forms: Readonly<Record<string, unknown>>;\n`;

  // 3. virtual:uivm/queries
  const viewsByName = new Map(views.map((v) => [v.name, v]));
  const collectTablesForView = (startView: ApplicationNode): string[] => {
    const out = new Set<string>(startView.metadata.tables ?? []);
    const seen = new Set<string>([startView.id]);
    let cur: ApplicationNode | undefined = startView;
    while (cur && typeof cur.metadata.from === "string") {
      const parent = viewsByName.get(cur.metadata.from);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      for (const t of parent.metadata.tables ?? []) out.add(t);
      cur = parent;
    }
    return [...out];
  };

  const queriesEntries: Record<string, unknown> = {};
  for (const v of views) {
    // Strip private columns from projected fields in client target
    const rawProjected = [...(v.metadata.selectedFields ?? [])].sort();
    const relevantTableNames = collectTablesForView(v);
    const filteredProjected = isClient
      ? rawProjected.filter((fn) => {
          for (const tName of relevantTableNames) {
            const tbl = tables.find((t) => t.name === tName);
            if (!tbl) continue;
            const fm = tbl.metadata.fields?.find((f) => f.name === fn);
            if (!isFieldNameClientVisible(fn, fm, tbl.metadata.publish)) return false;
          }
          return true;
        })
      : rawProjected;

    queriesEntries[v.name] = canonicalize({
      id: v.id,
      kind: v.kind,
      name: v.name,
      fingerprint: v.fingerprint,
      placement: v.placement,
      params: v.metadata.params,
      projectedFields: filteredProjected,
      limit: v.metadata.limit,
      from: v.metadata.from,
      with: v.metadata.with,
      state: v.metadata.state,
      ...(isClient
        ? {}
        : {
            tables: v.metadata.tables,
            where: v.metadata.where,
            orderBy: v.metadata.orderBy,
            groupBy: v.metadata.groupBy,
            aggregates: v.metadata.aggregates,
            includes: v.metadata.includes,
          }),
    });
  }
  const queriesCode = [
    `// Generated by @doeixd/uivm/compiler (target=${options.target}, version=${COMPILER_PROTOCOL_VERSION})`,
    `export const queries = ${JSON.stringify(canonicalize(queriesEntries), null, 2)} as const;`,
    "",
  ].join("\n");
  const queriesDts = `export declare const queries: Readonly<Record<string, unknown>>;\n`;

  // 4. virtual:uivm/routes
  const routesEntries: Record<string, unknown> = {};
  for (const r of routes) {
    const explained = explainRoute(graph, r.name);
    routesEntries[r.name] = canonicalize({
      id: r.id,
      routeId: r.name,
      path: r.metadata.path ?? "",
      fullPath: explained.fullPath,
      parentRouteId: r.metadata.parentRouteId,
      params: explained.params,
      views: explained.directViews,
      viewsOwned: explained.viewsOwned,
      surface: r.metadata.surface,
      fingerprint: r.fingerprint,
      ...(isClient ? {} : { chunks: explained.chunks }),
    });
  }
  const routesCode = [
    `// Generated by @doeixd/uivm/compiler (target=${options.target}, version=${COMPILER_PROTOCOL_VERSION})`,
    `export const routes = ${JSON.stringify(canonicalize(routesEntries), null, 2)} as const;`,
    "",
  ].join("\n");
  const routesDts = `export declare const routes: Readonly<Record<string, unknown>>;\n`;

  // 5. virtual:uivm/plans
  let optimization: OptimizeApplicationResult | undefined;
  let emittedBundle: CompiledPlanBundle | undefined;
  if (options.optimize) {
    const optOpts =
      typeof options.optimize === "object" ? options.optimize : {};
    optimization = optimizeApplication({
      ...optOpts,
      graph,
    });
    emittedBundle = isClient
      ? stripClientCompiledPlanBundle(optimization.bundle, graph)
      : optimization.bundle;
  }

  const plansEntries: Record<string, unknown> = {};
  for (const v of views) {
    const exp = explainView(graph, v.name);
    plansEntries[v.name] = canonicalize({
      viewId: exp.viewId,
      name: exp.name,
      fingerprint: exp.fingerprint,
      placement: exp.placement,
      stages: exp.stages.map((s) => ({
        order: s.order,
        stage: s.stage,
        placement: s.placement,
        limit: s.limit,
        sourceView: s.sourceView,
        ...(isClient ? {} : { detail: s.detail, orderBy: s.orderBy, groupBy: s.groupBy }),
      })),
    });
  }
  const plansCodeLines = [
    `// Generated by @doeixd/uivm/compiler (target=${options.target}, version=${COMPILER_PROTOCOL_VERSION})`,
    `export const protocolVersion = ${COMPILER_PROTOCOL_VERSION} as const;`,
    `export const graphFingerprint = ${JSON.stringify(graph.fingerprint)} as const;`,
    `export const plans = ${JSON.stringify(canonicalize(plansEntries), null, 2)} as const;`,
  ];
  const plansDtsLines = [
    `export declare const protocolVersion: ${COMPILER_PROTOCOL_VERSION};`,
    `export declare const graphFingerprint: string;`,
    `export declare const plans: Readonly<Record<string, unknown>>;`,
  ];
  if (emittedBundle) {
    plansCodeLines.push(
      `export const compiledPlans = ${JSON.stringify(canonicalize(emittedBundle), null, 2)} as const;`,
    );
    plansDtsLines.push(
      `export declare const compiledPlans: Readonly<Record<string, unknown>>;`,
    );
  }
  plansCodeLines.push("");
  plansDtsLines.push("");
  const plansCode = plansCodeLines.join("\n");
  const plansDts = plansDtsLines.join("\n");

  const modules: Record<VirtualModuleName, CompiledVirtualModule> = {
    schema: buildVirtualModule("schema", schemaCode, schemaDts),
    forms: buildVirtualModule("forms", formsCode, formsDts),
    queries: buildVirtualModule("queries", queriesCode, queriesDts),
    routes: buildVirtualModule("routes", routesCode, routesDts),
    plans: buildVirtualModule("plans", plansCode, plansDts),
  };

  const files: Record<string, string> = {};
  const sortedVirtualNames: VirtualModuleName[] = ["forms", "plans", "queries", "routes", "schema"];
  for (const vm of sortedVirtualNames) {
    files[modules[vm].virtualId] = modules[vm].code;
  }

  const fingerprint = sha256(
    canonicalJson({
      version: COMPILER_PROTOCOL_VERSION,
      target: options.target,
      graphFingerprint: graph.fingerprint,
      modules: sortedVirtualNames.map((vm) => ({
        virtualId: modules[vm].virtualId,
        fingerprint: modules[vm].fingerprint,
      })),
    }),
  );

  return {
    version: COMPILER_PROTOCOL_VERSION,
    target: options.target,
    graphFingerprint: graph.fingerprint,
    fingerprint,
    modules,
    files,
    ...(optimization ? { optimization } : {}),
  };
}

// ============================================================================
// Trace Profiler Helper (for `uivm profile --trace <file>`)
// ============================================================================

export interface TraceEventLike {
  readonly version?: number;
  readonly generation?: number;
  readonly seq?: number;
  readonly origin?: "browser" | "server";
  readonly traceId?: string;
  readonly eventId?: string;
  readonly parentIds?: readonly string[];
  readonly definitionId?: string;
  readonly instanceId?: string;
  readonly kind: string;
  readonly fields?: readonly string[];
  readonly rowsIn?: number;
  readonly rowsOut?: number;
  readonly bytes?: number;
  readonly durationMs?: number;
}

export interface TraceSequenceGap {
  readonly origin: string;
  readonly generation: number;
  readonly expectedSeq: number;
  readonly actualSeq: number;
  readonly missing: number;
}

export interface TraceProfileReport {
  readonly version: typeof COMPILER_PROTOCOL_VERSION;
  readonly totalEvents: number;
  readonly malformedEvents: number;
  readonly gapDetected: boolean;
  readonly droppedCount: number;
  readonly sequenceGaps: readonly TraceSequenceGap[];
  readonly byKind: Readonly<Record<string, number>>;
  readonly totalBytes: number;
  readonly totalRowsIn: number;
  readonly totalRowsOut: number;
  readonly durationMs: {
    readonly total: number;
    readonly count: number;
    readonly avg: number;
    readonly p50: number;
    readonly p95: number;
    readonly max: number;
  };
  readonly definitions: Readonly<
    Record<
      string,
      {
        readonly events: number;
        readonly bytes: number;
        readonly rowsIn: number;
        readonly rowsOut: number;
        readonly durationMs: number;
        readonly binds: number;
        readonly disposes: number;
        readonly retainedBinds: number;
      }
    >
  >;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function profileTrace(raw: unknown): TraceProfileReport {
  const events: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { events?: unknown }).events)
      ? ((raw as { events: unknown[] }).events)
      : [];

  const rawObj = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as { gap?: unknown; droppedCount?: unknown; summary?: { droppedCount?: unknown } })
    : undefined;
  const explicitGap = rawObj?.gap === true;
  const explicitDropped =
    typeof rawObj?.droppedCount === "number" && Number.isFinite(rawObj.droppedCount) && rawObj.droppedCount > 0
      ? Math.floor(rawObj.droppedCount)
      : typeof rawObj?.summary?.droppedCount === "number" &&
          Number.isFinite(rawObj.summary.droppedCount) &&
          rawObj.summary.droppedCount > 0
        ? Math.floor(rawObj.summary.droppedCount)
        : 0;

  const byKind: Record<string, number> = {};
  let validEvents = 0;
  let malformedEvents = 0;
  let totalBytes = 0;
  let totalRowsIn = 0;
  let totalRowsOut = 0;
  const durations: number[] = [];
  const lastSeqByStream = new Map<string, number>();
  const sequenceGaps: TraceSequenceGap[] = [];
  let inferredMissing = 0;

  const defs = new Map<
    string,
    {
      events: number;
      bytes: number;
      rowsIn: number;
      rowsOut: number;
      durationMs: number;
      binds: number;
      disposes: number;
    }
  >();

  for (const item of events) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as TraceEventLike).kind !== "string" ||
      (item as TraceEventLike).kind.trim().length === 0
    ) {
      malformedEvents++;
      continue;
    }
    const ev = item as TraceEventLike;
    validEvents++;

    // Detect per-(origin, generation) sequence gaps when numeric seq is present
    if (typeof ev.seq === "number" && Number.isInteger(ev.seq) && ev.seq >= 0) {
      const origin = typeof ev.origin === "string" ? ev.origin : "unknown";
      const gen = typeof ev.generation === "number" && Number.isFinite(ev.generation) ? ev.generation : 0;
      const streamKey = `${origin}#${gen}`;
      const prevSeq = lastSeqByStream.get(streamKey);
      if (prevSeq !== undefined && ev.seq > prevSeq + 1) {
        const missing = ev.seq - prevSeq - 1;
        inferredMissing += missing;
        sequenceGaps.push({
          origin,
          generation: gen,
          expectedSeq: prevSeq + 1,
          actualSeq: ev.seq,
          missing,
        });
      }
      if (prevSeq === undefined || ev.seq > prevSeq) {
        lastSeqByStream.set(streamKey, ev.seq);
      }
    }

    byKind[ev.kind] = (byKind[ev.kind] ?? 0) + 1;
    const b = typeof ev.bytes === "number" && Number.isFinite(ev.bytes) && ev.bytes >= 0 ? ev.bytes : 0;
    const ri = typeof ev.rowsIn === "number" && Number.isFinite(ev.rowsIn) && ev.rowsIn >= 0 ? ev.rowsIn : 0;
    const ro = typeof ev.rowsOut === "number" && Number.isFinite(ev.rowsOut) && ev.rowsOut >= 0 ? ev.rowsOut : 0;
    const dm =
      typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs >= 0
        ? ev.durationMs
        : undefined;
    totalBytes += b;
    totalRowsIn += ri;
    totalRowsOut += ro;
    if (dm !== undefined) durations.push(dm);

    const defId =
      typeof ev.definitionId === "string" && ev.definitionId.length > 0 ? ev.definitionId : "(unknown)";
    const cur = defs.get(defId) ?? {
      events: 0,
      bytes: 0,
      rowsIn: 0,
      rowsOut: 0,
      durationMs: 0,
      binds: 0,
      disposes: 0,
    };
    cur.events++;
    cur.bytes += b;
    cur.rowsIn += ri;
    cur.rowsOut += ro;
    if (dm !== undefined) cur.durationMs += dm;
    if (ev.kind === "bind") cur.binds++;
    if (ev.kind === "dispose") cur.disposes++;
    defs.set(defId, cur);
  }

  durations.sort((a, b) => a - b);
  let totalDur = 0;
  for (let idx = 0; idx < durations.length; idx++) {
    totalDur += durations[idx]!;
  }

  const sortedByKind: Record<string, number> = {};
  for (const k of Object.keys(byKind).sort()) sortedByKind[k] = byKind[k]!;

  const definitions: Record<string, TraceProfileReport["definitions"][string]> = {};
  for (const k of [...defs.keys()].sort()) {
    const d = defs.get(k)!;
    definitions[k] = {
      events: d.events,
      bytes: d.bytes,
      rowsIn: d.rowsIn,
      rowsOut: d.rowsOut,
      durationMs: Number(d.durationMs.toFixed(3)),
      binds: d.binds,
      disposes: d.disposes,
      retainedBinds: Math.max(0, d.binds - d.disposes),
    };
  }

  const droppedCount = Math.max(explicitDropped, inferredMissing);
  const gapDetected = explicitGap || droppedCount > 0 || sequenceGaps.length > 0;

  return {
    version: COMPILER_PROTOCOL_VERSION,
    totalEvents: validEvents,
    malformedEvents,
    gapDetected,
    droppedCount,
    sequenceGaps,
    byKind: sortedByKind,
    totalBytes,
    totalRowsIn,
    totalRowsOut,
    durationMs: {
      total: Number(totalDur.toFixed(3)),
      count: durations.length,
      avg: durations.length > 0 ? Number((totalDur / durations.length).toFixed(3)) : 0,
      p50: Number(percentile(durations, 50).toFixed(3)),
      p95: Number(percentile(durations, 95).toFixed(3)),
      max: durations.length > 0 ? Number(durations[durations.length - 1]!.toFixed(3)) : 0,
    },
    definitions,
  };
}

// ============================================================================
// Public API 5: Headless CLI (`runUivmCli`)
// ============================================================================

function parseCliArgs(argv: readonly string[]): {
  readonly command: string;
  readonly positional: string[];
  readonly flags: Record<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const VALUE_FLAGS = new Set(["entry", "target", "out", "trace", "root"]);

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
          flags[key] = argv[i + 1]!;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
    i++;
  }

  const command = positional[0] ?? "help";
  return { command, positional: positional.slice(1), flags };
}

function discoverDefaultEntry(options?: UivmCliOptions): string | readonly string[] {
  if (options?.entry) return options.entry;
  if (options?.files) {
    const keys = Object.keys(options.files).map((k) => toPosixPath(k).replace(/^\/+/, "")).sort();
    const preferred =
      keys.find((k) => k.endsWith("uivm.app.ts")) ??
      keys.find((k) => k.endsWith("routes.ts")) ??
      keys.find((k) => k.endsWith("views.ts")) ??
      keys[0];
    if (preferred) return preferred;
  }
  const cwd = options?.cwd ?? process.cwd();
  const candidates = [
    "src/uivm.app.ts",
    "uivm.app.ts",
    "src/shared/routes.ts",
    "src/shared/views.ts",
    "src/index.ts",
  ];
  for (const c of candidates) {
    const full = path.resolve(cwd, c);
    if (fs.existsSync(full)) return c;
  }
  return "src/uivm.app.ts";
}

function formatDiagnosticLine(d: CompilerDiagnostic): string {
  const loc = `${d.sourceSpan.file}:${d.sourceSpan.line}:${d.sourceSpan.column}`;
  const tag = d.suppressed ? `${d.severity.toUpperCase()} (suppressed)` : d.severity.toUpperCase();
  return `[${d.code}] ${tag} (${d.confidence}) ${loc} — ${d.message}\n  -> ${d.suggestedAction}`;
}

export function runUivmCli(
  argv: readonly string[],
  options?: UivmCliOptions,
): UivmCliResult {
  const { command, positional, flags } = parseCliArgs(argv);
  const asJson = Boolean(flags.json);

  if (command === "help" || flags.help) {
    return {
      exitCode: 0,
      stdout: [
        "Usage: uivm <command> [options]",
        "",
        "Commands:",
        "  inspect [--json] [--entry <path>]                           Inspect analyzed application graph",
        "  explain <view> [--optimized] [--trace <file>] [--json]      Explain view execution stages & optimized plan",
        "  optimize [--entry <path>] [--trace <file>] [--json]         Run whole-app query optimizer & print savings",
        "  routes [--json] [--entry <path>]                            List routes, layouts, owned & unused views",
        "  schema [--json] [--entry <path>]                            List tables, local state, columns & codecs",
        "  generate [--check] [--target client|server]                 Generate or check deterministic virtual modules",
        "  check [--strict] [--json] [--entry <path>]                  Run static diagnostics (UIVM101-UIVM302)",
        "  analyze [--json] [--entry <path>]                           Full static analysis report",
        "  profile --trace <file> [--json]                             Analyze a redacted UIVM trace JSON file",
      ].join("\n"),
      stderr: "",
    };
  }

  // `profile --trace <file>` does not require an app entry
  if (command === "profile") {
    const traceFile = typeof flags.trace === "string" ? flags.trace : positional[0];
    if (!traceFile) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "Missing required --trace <file> argument.",
      };
    }
    let rawText: string | undefined;
    const normalizedTraceKey = toPosixPath(traceFile).replace(/^\/+/, "");
    if (options?.files) {
      for (const [k, v] of Object.entries(options.files)) {
        if (toPosixPath(k).replace(/^\/+/, "") === normalizedTraceKey || k === traceFile) {
          rawText = v;
          break;
        }
      }
    }
    if (rawText === undefined) {
      const resolved = path.isAbsolute(traceFile)
        ? traceFile
        : path.resolve(options?.cwd ?? process.cwd(), traceFile);
      try {
        rawText = fs.readFileSync(resolved, "utf8");
      } catch (err) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Unable to read trace file "${traceFile}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Invalid JSON in trace file "${traceFile}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const report = profileTrace(parsed);
    if (asJson) {
      return { exitCode: 0, stdout: JSON.stringify(canonicalize(report), null, 2), stderr: "" };
    }
    const lines = [
      `Trace Profile (v${report.version})`,
      `Events: ${report.totalEvents} | Bytes: ${report.totalBytes} | Rows: ${report.totalRowsIn} in / ${report.totalRowsOut} out`,
      `Duration: total=${report.durationMs.total}ms avg=${report.durationMs.avg}ms p50=${report.durationMs.p50}ms p95=${report.durationMs.p95}ms max=${report.durationMs.max}ms`,
      `By kind: ${Object.entries(report.byKind).map(([k, v]) => `${k}=${v}`).join(", ") || "(none)"}`,
    ];
    for (const [defId, stat] of Object.entries(report.definitions)) {
      lines.push(
        `  ${defId}: events=${stat.events} bytes=${stat.bytes} rows=${stat.rowsIn}/${stat.rowsOut} dur=${stat.durationMs}ms retainedBinds=${stat.retainedBinds}`,
      );
    }
    return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
  }

  const entry = typeof flags.entry === "string" ? flags.entry : discoverDefaultEntry(options);
  const rootDir = typeof flags.root === "string" ? flags.root : options?.cwd;
  const graph = analyzeApplication({
    entry,
    rootDir,
    files: options?.files,
    diagnostics: options?.diagnostics,
    expectedFingerprints: options?.expectedFingerprints,
  });

  if (command === "inspect") {
    if (asJson) {
      return { exitCode: 0, stdout: JSON.stringify(canonicalize(graph), null, 2), stderr: "" };
    }
    const activeDiags = graph.diagnostics.filter((d) => !d.suppressed);
    const lines = [
      `UIVM Application Graph (v${graph.version})`,
      `Entry: ${graph.entry}`,
      `Fingerprint: ${graph.fingerprint}`,
      `Modules: ${graph.modules.length} | Nodes: ${graph.nodes.length} | Edges: ${graph.edges.length} | Diagnostics: ${activeDiags.length}`,
      ...graph.nodes.map(
        (n) => `  [${n.kind}] ${n.name} (${n.placement ?? "shared"}) @ ${n.sourceSpan.file}:${n.sourceSpan.line}`,
      ),
    ];
    return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
  }

  const loadOptionalTrace = (): { readonly ok: true; readonly trace?: unknown } | { readonly ok: false; readonly error: string } => {
    const traceFile = typeof flags.trace === "string" ? flags.trace : undefined;
    if (!traceFile) return { ok: true, trace: undefined };
    let rawText: string | undefined;
    const normalizedTraceKey = toPosixPath(traceFile).replace(/^\/+/, "");
    if (options?.files) {
      for (const [k, v] of Object.entries(options.files)) {
        if (toPosixPath(k).replace(/^\/+/, "") === normalizedTraceKey || k === traceFile) {
          rawText = v;
          break;
        }
      }
    }
    if (rawText === undefined) {
      const resolved = path.isAbsolute(traceFile)
        ? traceFile
        : path.resolve(options?.cwd ?? process.cwd(), traceFile);
      try {
        rawText = fs.readFileSync(resolved, "utf8");
      } catch (err) {
        return {
          ok: false,
          error: `Unable to read trace file "${traceFile}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    try {
      return { ok: true, trace: JSON.parse(rawText) };
    } catch (err) {
      return {
        ok: false,
        error: `Invalid JSON in trace file "${traceFile}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  if (command === "optimize") {
    const loaded = loadOptionalTrace();
    if (!loaded.ok) {
      return { exitCode: 1, stdout: "", stderr: loaded.error };
    }
    const opt = optimizeApplication({
      graph,
      ...(loaded.trace !== undefined
        ? { trace: loaded.trace as OptimizeApplicationOptions["trace"] }
        : {}),
    });
    if (asJson) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          canonicalize({
            version: COMPILER_PROTOCOL_VERSION,
            report: opt.report,
            bundle: opt.bundle,
            diagnostics: opt.diagnostics,
          }),
          null,
          2,
        ),
        stderr: "",
      };
    }
    const r = opt.report;
    const lines = [
      `UIVM Whole-App Query Optimizer (v${r.protocolVersion})`,
      `Graph Fingerprint: ${r.graphFingerprint}`,
      `Bundle Fingerprint: ${opt.bundle.bundleFingerprint}`,
      `Views: ${r.totalViews} | Minimal Projections: ${r.minimalProjectionViews} | Widened: ${r.widenedViews}`,
      `Pruned Columns: ${r.totalPrunedColumns} | Pruned Includes: ${r.totalPrunedIncludes} | relCount Rewrites: ${r.totalRelCountRewrites}`,
      `Merged Cuts: ${r.totalMergedCuts} (saved ${r.totalSavedSubscriptions} subscription(s)) | Pushdowns: ${r.totalPushedPredicates} pushed / ${r.totalClientKeptPredicates} client-kept`,
      `Estimated Wire Savings: ~${Math.round(r.estimatedWireSavingsRatio * 100)}%`,
    ];
    for (const mc of r.mergedCuts) {
      lines.push(
        `  [merge] ${mc.physicalCutName} <= [${mc.subsumedViews.join(", ")}] on routes [${mc.routeIds.join(", ")}]`,
      );
    }
    for (const rc of r.relCountRewrites) {
      lines.push(
        `  [relCount] ${rc.viewName}.${rc.includeField} -> ${rc.synthesizedViewName} (pruned: [${rc.prunedChildColumns.join(", ")}])`,
      );
    }
    for (const pd of r.pushdownRewrites) {
      lines.push(`  [pushdown:${pd.status}] ${pd.derivedViewName} -> ${pd.parentViewName}: ${pd.reason}`);
    }
    for (const pgo of r.pgoRecommendations) {
      lines.push(`  [pgo:${pgo.kind}] ${pgo.viewName}: ${pgo.message}`);
    }
    if (opt.diagnostics.length > 0) {
      lines.push(`Diagnostics:`, ...opt.diagnostics.map((d) => `  ${formatDiagnosticLine(d)}`));
    }
    return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
  }

  if (command === "explain") {
    const viewName = positional[0];
    if (!viewName) {
      return { exitCode: 1, stdout: "", stderr: "Missing <view> argument for `uivm explain <view>`." };
    }
    try {
      if (flags.optimized) {
        const loaded = loadOptionalTrace();
        if (!loaded.ok) {
          return { exitCode: 1, stdout: "", stderr: loaded.error };
        }
        const opt = optimizeApplication({
          graph,
          ...(loaded.trace !== undefined
            ? { trace: loaded.trace as OptimizeApplicationOptions["trace"] }
            : {}),
        });
        const optExp = opt.explainOptimizedView(viewName);
        if (asJson) {
          return { exitCode: 0, stdout: JSON.stringify(canonicalize(optExp), null, 2), stderr: "" };
        }
        const lines = [
          `Optimized View: ${optExp.viewName} (${optExp.kind})`,
          `Plan Fingerprint: ${optExp.after.planFingerprint}`,
          `Before: wireProjection=${optExp.before.wireProjection} fields=[${optExp.before.selectedFields.join(", ") || "*"}] includes=[${optExp.before.includes.join(", ")}]`,
          `After:  wireProjection=${optExp.after.wireProjection} prunedCols=${optExp.after.prunedColumnCount} wireSavings=~${Math.round(optExp.after.estimatedWireSavingsRatio * 100)}%`,
          `Summary: ${optExp.summary}`,
        ];
        if (optExp.after.projectedColumns) {
          for (const [tName, cols] of Object.entries(optExp.after.projectedColumns)) {
            lines.push(`  SQL/Wire Projection (${tName}): [${cols.join(", ")}]`);
          }
        }
        if (optExp.diagnostics.length > 0) {
          lines.push(`Diagnostics:`, ...optExp.diagnostics.map((d) => `  ${formatDiagnosticLine(d)}`));
        }
        return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
      }

      const explanation = explainView(graph, viewName);
      if (asJson) {
        return { exitCode: 0, stdout: JSON.stringify(canonicalize(explanation), null, 2), stderr: "" };
      }
      const lines = [
        `View: ${explanation.name} (${explanation.kind}, placement=${explanation.placement})`,
        `Fingerprint: ${explanation.fingerprint}`,
        `Source: ${explanation.sourceSpan.file}:${explanation.sourceSpan.line}:${explanation.sourceSpan.column}`,
        `Tables: ${explanation.tables.join(", ") || "(none)"}`,
        `Pipeline Stages:`,
        ...explanation.stages.map(
          (s) => `  ${s.order}. [${s.placement}] ${s.stage} (${s.sourceView}): ${s.detail}`,
        ),
      ];
      if (explanation.diagnostics.length > 0) {
        lines.push(`Diagnostics:`, ...explanation.diagnostics.map((d) => `  ${formatDiagnosticLine(d)}`));
      }
      return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (command === "routes") {
    const routeNodes = graph.nodes.filter((n) => n.kind === "route");
    const explanations = routeNodes.map((r) => explainRoute(graph, r.name));
    if (asJson) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          canonicalize({ version: COMPILER_PROTOCOL_VERSION, routes: explanations }),
          null,
          2,
        ),
        stderr: "",
      };
    }
    const lines = [
      `Routes (${explanations.length}):`,
      ...explanations.map(
        (r) =>
          `  ${r.routeId} (${r.fullPath}) views=[${r.viewsOwned.join(", ")}]${r.candidateUnusedViews.length ? ` unused?=[${r.candidateUnusedViews.join(", ")}]` : ""}`,
      ),
    ];
    return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
  }

  if (command === "schema") {
    const schemaNodes = graph.nodes.filter(
      (n) =>
        n.kind === "table" ||
        n.kind === "localTable" ||
        n.kind === "localSingleton" ||
        n.kind === "collection",
    );
    if (asJson) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          canonicalize({ version: COMPILER_PROTOCOL_VERSION, entities: schemaNodes }),
          null,
          2,
        ),
        stderr: "",
      };
    }
    const lines = [
      `Schema Entities (${schemaNodes.length}):`,
      ...schemaNodes.map((n) => {
        const fieldNames = (n.metadata.fields ?? []).map((f) => f.name).join(", ");
        return `  [${n.kind}] ${n.name}${fieldNames ? ` { ${fieldNames} }` : ""}${n.metadata.persist ? ` persist="${n.metadata.persist}"` : ""}`;
      }),
    ];
    return { exitCode: 0, stdout: lines.join("\n"), stderr: "" };
  }

  if (command === "generate") {
    const targetFlag = flags.target;
    if (targetFlag !== undefined && targetFlag !== "client" && targetFlag !== "server") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Invalid --target "${String(targetFlag)}". Expected "client" or "server".`,
      };
    }
    const targets: Array<"client" | "server"> =
      targetFlag === "client" || targetFlag === "server" ? [targetFlag] : ["client", "server"];
    const compiledByTarget: Record<string, CompiledApplication> = {};
    for (const t of targets) {
      compiledByTarget[t] = compileApplication(graph, { target: t });
    }

    const isCheck = Boolean(flags.check);
    const outDir = typeof flags.out === "string" ? flags.out : undefined;

    if (isCheck) {
      const drifted: string[] = [];
      if (outDir) {
        const normalizedOut = toPosixPath(outDir).replace(/\/+$/, "");
        for (const t of targets) {
          const comp = compiledByTarget[t]!;
          for (const vmName of Object.keys(comp.modules).sort() as VirtualModuleName[]) {
            const relFile = `${normalizedOut}/${t}/${vmName}.ts`;
            const expected = comp.modules[vmName].code;
            let actual: string | undefined;
            if (options?.files) {
              actual = options.files[relFile] ?? options.files[relFile.replace(/^\.\//, "")];
            } else {
              const abs = path.resolve(options?.cwd ?? process.cwd(), relFile);
              try {
                actual = fs.readFileSync(abs, "utf8");
              } catch {
                actual = undefined;
              }
            }
            if (actual !== expected) {
              drifted.push(relFile);
            }
          }
        }
      } else {
        // Verify deterministic reproducibility & check for blocking errors
        for (const t of targets) {
          const secondPass = compileApplication(graph, { target: t });
          if (secondPass.fingerprint !== compiledByTarget[t]!.fingerprint) {
            drifted.push(`nondeterministic:${t}`);
          }
        }
        const errors = graph.diagnostics.filter((d) => !d.suppressed && d.severity === "error");
        if (errors.length > 0) {
          const msg = errors.map(formatDiagnosticLine).join("\n");
          return {
            exitCode: 1,
            stdout: asJson ? JSON.stringify(canonicalize({ ok: false, errors }), null, 2) : "",
            stderr: `Cannot validate generated output due to ${errors.length} error(s):\n${msg}`,
          };
        }
      }

      if (drifted.length > 0) {
        const payload = { version: COMPILER_PROTOCOL_VERSION, ok: false, drifted };
        return {
          exitCode: 1,
          stdout: asJson ? JSON.stringify(canonicalize(payload), null, 2) : "",
          stderr: `Generated artifacts out of date (${drifted.length}): ${drifted.join(", ")}`,
        };
      }

      const payload = {
        version: COMPILER_PROTOCOL_VERSION,
        ok: true,
        fingerprints: Object.fromEntries(
          targets.map((t) => [t, compiledByTarget[t]!.fingerprint]),
        ),
      };
      return {
        exitCode: 0,
        stdout: asJson
          ? JSON.stringify(canonicalize(payload), null, 2)
          : `Generated artifacts up to date (${targets.map((t) => `${t}=${compiledByTarget[t]!.fingerprint.slice(0, 12)}`).join(", ")}).`,
        stderr: "",
      };
    }

    if (outDir && !options?.files) {
      const baseAbs = path.resolve(options?.cwd ?? process.cwd(), outDir);
      for (const t of targets) {
        const comp = compiledByTarget[t]!;
        const targetDir = path.join(baseAbs, t);
        fs.mkdirSync(targetDir, { recursive: true });
        for (const vmName of Object.keys(comp.modules).sort() as VirtualModuleName[]) {
          const filePath = path.join(targetDir, `${vmName}.ts`);
          const nextContent = comp.modules[vmName].code;
          const prevContent = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : undefined;
          if (prevContent !== nextContent) {
            fs.writeFileSync(filePath, nextContent, "utf8");
          }
        }
      }
    }

    return {
      exitCode: 0,
      stdout: asJson
        ? JSON.stringify(canonicalize(compiledByTarget), null, 2)
        : `Compiled targets: ${targets.map((t) => `${t} (${compiledByTarget[t]!.fingerprint.slice(0, 12)})`).join(", ")}`,
      stderr: "",
    };
  }

  if (command === "check") {
    const strict = Boolean(flags.strict);
    const active = graph.diagnostics.filter((d) => !d.suppressed);
    const errors = active.filter((d) => d.severity === "error");
    const warnings = active.filter((d) => d.severity === "warn");
    const failed = errors.length > 0 || (strict && warnings.length > 0);

    if (asJson) {
      return {
        exitCode: failed ? 1 : 0,
        stdout: JSON.stringify(
          canonicalize({
            version: COMPILER_PROTOCOL_VERSION,
            ok: !failed,
            strict,
            errorCount: errors.length,
            warningCount: warnings.length,
            diagnostics: graph.diagnostics,
          }),
          null,
          2,
        ),
        stderr: "",
      };
    }

    const output =
      active.length === 0
        ? `Check passed (0 diagnostics, fingerprint=${graph.fingerprint.slice(0, 12)}).`
        : active.map(formatDiagnosticLine).join("\n");
    return {
      exitCode: failed ? 1 : 0,
      stdout: failed ? "" : output,
      stderr: failed ? output : "",
    };
  }

  if (command === "analyze") {
    const viewExplanations = graph.nodes
      .filter((n) => n.kind === "view" || n.kind === "derivedView" || n.kind === "derivedValue")
      .map((n) => explainView(graph, n.name));
    const routeExplanations = graph.nodes
      .filter((n) => n.kind === "route")
      .map((n) => explainRoute(graph, n.name));
    const report = {
      version: COMPILER_PROTOCOL_VERSION,
      graph,
      views: viewExplanations,
      routes: routeExplanations,
    };
    if (asJson) {
      return { exitCode: 0, stdout: JSON.stringify(canonicalize(report), null, 2), stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: [
        `UIVM Static Analysis (v${COMPILER_PROTOCOL_VERSION})`,
        `Fingerprint: ${graph.fingerprint}`,
        `Modules: ${graph.modules.length} | Nodes: ${graph.nodes.length} | Views: ${viewExplanations.length} | Routes: ${routeExplanations.length} | Diagnostics: ${graph.diagnostics.filter((d) => !d.suppressed).length}`,
      ].join("\n"),
      stderr: "",
    };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown command "${command}". Run \`uivm --help\` for available commands.`,
  };
}
