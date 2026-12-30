/**
 * Automatic Whole-Application Query Optimizer (`@doeixd/uivm/compiler`).
 *
 * Pure, build-only + lightweight runtime-plan-types module with ZERO Vite,
 * DOM, SQLite, or Node-builtin runtime dependencies.
 *
 * Composes 5 semantics-preserving optimization passes over `ApplicationGraph`:
 *   Pass 1 — Whole-app fixpoint field demand propagation & projection pruning
 *   Pass 2 — Dead `include()` pruning & `include()` -> pure-server `relCount` rewrite
 *   Pass 3 — Route-level cross-view cut merging & subsumption (MQO)
 *   Pass 4 — Safe derived-view predicate pushdown (IR-only, keeping local state client-side)
 *   Pass 5 — Profile-Guided Optimization (PGO) from `TraceEvent` v1 / `TraceProfileReport`
 */
import type {
  ApplicationGraph,
  ApplicationNode,
  CompilerDiagnostic,
  IncludeMetadata,
  JoinMetadata,
  SourceSpan,
  TraceEventLike,
  TraceProfileReport,
} from "./compiler.js";

// ============================================================================
// Public Data Model & Plan Bundle Types
// ============================================================================

export const OPTIMIZER_PROTOCOL_VERSION = 1 as const;

export type FieldDemandConsumerKind =
  | "surface"
  | "component"
  | "template"
  | "jsx"
  | "derivedView"
  | "derivedValue"
  | "route";

export interface FieldDemandInclude {
  readonly field: string;
  readonly columns: readonly string[] | "*" | "count-only";
}

export interface FieldDemand {
  readonly consumerId: string;
  readonly consumerKind: FieldDemandConsumerKind;
  readonly viewName: string;
  readonly tableName?: string;
  readonly columns: readonly string[] | "*";
  readonly includeFields?: readonly FieldDemandInclude[];
  readonly reasons?: readonly string[];
  readonly confidence: "proven" | "inferred";
  readonly sourceSpan?: SourceSpan;
  readonly wideningReason?: string;
}

export interface RelCountRewrite {
  readonly viewName: string;
  readonly includeField: string;
  readonly childTable: string;
  readonly foreignKey: string;
  readonly parentKey: string;
  readonly synthesizedViewName: string;
  readonly prunedChildColumns: readonly string[];
  readonly estimatedWireSavingsRatio: number;
}

export type PushdownPredicateOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "and"
  | "or"
  | "inArray"
  | "isNull"
  | "isNotNull";

export type PushdownPredicateIr =
  | {
      readonly op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte";
      readonly field: string;
      readonly value?: unknown;
      readonly param?: string;
    }
  | {
      readonly op: "inArray";
      readonly field: string;
      readonly values?: readonly unknown[];
      readonly param?: string;
    }
  | {
      readonly op: "isNull" | "isNotNull";
      readonly field: string;
    }
  | {
      readonly op: "and" | "or";
      readonly args: readonly PushdownPredicateIr[];
    };

export interface PushdownRewrite {
  readonly derivedViewName: string;
  readonly parentViewName: string;
  readonly status: "pushed" | "kept-client";
  readonly reason: string;
  readonly sourceExpression?: string;
  readonly predicates?: readonly PushdownPredicateIr[];
  readonly referencedColumns: readonly string[];
  readonly referencedLocalState: readonly string[];
  readonly referencedParams: readonly string[];
}

export interface MergedCutClientRefinement {
  readonly columns: readonly string[] | "*";
  readonly extraWhere?: readonly string[];
  readonly filterPredicate?: PushdownPredicateIr;
  readonly limit?: number;
}

export interface MergedCutPlan {
  readonly physicalCutName: string;
  readonly rootTable: string;
  readonly routeIds: readonly string[];
  readonly logicalViews: readonly string[];
  readonly subsumedViews: readonly string[];
  readonly unionProjectedColumns: Readonly<Record<string, readonly string[]>> | "*";
  readonly maxLimit?: number;
  readonly clientRefinements: Readonly<Record<string, MergedCutClientRefinement>>;
  readonly savedSubscriptions: number;
}

export interface PgoRecommendation {
  readonly kind: "unused-cut" | "overscan-tuning" | "limit-tuning" | "hot-column-split";
  readonly viewName: string;
  readonly message: string;
  readonly suggestedOverscan?: number;
  readonly suggestedLimit?: number;
  readonly hotColumns?: readonly string[];
  readonly evidence: Readonly<Record<string, unknown>>;
}

export interface CompiledViewPlan {
  readonly viewName: string;
  readonly planFingerprint: string;
  readonly rootTable?: string;
  readonly wireProjection: "full" | "minimal";
  readonly projectedColumns?: Readonly<Record<string, readonly string[]>>;
  readonly mandatoryColumns?: Readonly<Record<string, readonly string[]>>;
  readonly prunedColumns?: Readonly<Record<string, readonly string[]>>;
  readonly privateColumns?: Readonly<Record<string, readonly string[]>>;
  readonly prunedIncludes?: readonly string[];
  readonly relCountRewrites?: readonly RelCountRewrite[];
  readonly mergedInto?: string;
  readonly pushdownPredicates?: readonly PushdownPredicateIr[];
  readonly recommendedOverscan?: number;
  readonly recommendedLimit?: number;
}

export interface WideningCulprit {
  readonly consumerId: string;
  readonly reason: string;
  readonly sourceSpan?: SourceSpan;
}

export interface OptimizedViewPlan extends CompiledViewPlan {
  readonly viewId: string;
  readonly kind: "view" | "derivedView" | "derivedValue";
  readonly sqlProjectedColumns?: Readonly<Record<string, readonly string[]>>;
  readonly widenedToStar: boolean;
  readonly wideningCulprits: readonly WideningCulprit[];
  readonly demands: readonly FieldDemand[];
  readonly totalTableColumns: number;
  readonly retainedColumnCount: number;
  readonly prunedColumnCount: number;
  readonly estimatedWireSavingsRatio: number;
}

export interface RouteSsrPlan {
  readonly routeId: string;
  readonly fullPath: string;
  readonly criticalViews: readonly string[];
  readonly deferredViews: readonly string[];
  readonly mergedCuts: readonly string[];
}

export interface CompiledPlanBundle {
  readonly protocolVersion: typeof OPTIMIZER_PROTOCOL_VERSION;
  readonly graphFingerprint: string;
  readonly bundleFingerprint: string;
  readonly views: Readonly<Record<string, CompiledViewPlan>>;
  readonly mergedCuts: readonly MergedCutPlan[];
  readonly relCountRewrites: readonly RelCountRewrite[];
  readonly pushdownRewrites: readonly PushdownRewrite[];
  readonly sqlProjections: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  readonly privateColumns?: Readonly<Record<string, readonly string[]>>;
  readonly routeSsrPlans: Readonly<Record<string, RouteSsrPlan>>;
}

export interface OptimizationReport {
  readonly protocolVersion: typeof OPTIMIZER_PROTOCOL_VERSION;
  readonly graphFingerprint: string;
  readonly totalViews: number;
  readonly minimalProjectionViews: number;
  readonly widenedViews: number;
  readonly totalPrunedColumns: number;
  readonly totalPrunedIncludes: number;
  readonly totalRelCountRewrites: number;
  readonly totalMergedCuts: number;
  readonly totalSavedSubscriptions: number;
  readonly totalPushedPredicates: number;
  readonly totalClientKeptPredicates: number;
  readonly estimatedWireSavingsRatio: number;
  readonly views: Readonly<Record<string, OptimizedViewPlan>>;
  readonly mergedCuts: readonly MergedCutPlan[];
  readonly relCountRewrites: readonly RelCountRewrite[];
  readonly pushdownRewrites: readonly PushdownRewrite[];
  readonly pgoRecommendations: readonly PgoRecommendation[];
}

export interface OptimizedViewExplanation {
  readonly protocolVersion: typeof OPTIMIZER_PROTOCOL_VERSION;
  readonly viewName: string;
  readonly viewId: string;
  readonly kind: "view" | "derivedView" | "derivedValue";
  readonly before: {
    readonly wireProjection: "full" | "minimal";
    readonly selectedFields: readonly string[];
    readonly includes: readonly string[];
    readonly placement: string;
    readonly limit?: number;
  };
  readonly after: OptimizedViewPlan;
  readonly mergedCut?: MergedCutPlan;
  readonly relCountRewrites: readonly RelCountRewrite[];
  readonly pushdownRewrites: readonly PushdownRewrite[];
  readonly pgoRecommendations: readonly PgoRecommendation[];
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly summary: string;
}

export interface OptimizeApplicationOptions {
  readonly graph: ApplicationGraph;
  readonly externalDemands?: readonly FieldDemand[];
  readonly trace?:
    | TraceProfileReport
    | readonly TraceEventLike[]
    | { readonly events: readonly TraceEventLike[]; readonly [key: string]: unknown };
  readonly enableProjectionPruning?: boolean;
  readonly enableCutMerging?: boolean;
  readonly enableRelCountRewrite?: boolean;
  readonly enablePredicatePushdown?: boolean;
  readonly enablePgo?: boolean;
}

export interface OptimizeApplicationResult {
  readonly graph: ApplicationGraph;
  readonly bundle: CompiledPlanBundle;
  readonly report: OptimizationReport;
  readonly diagnostics: readonly CompilerDiagnostic[];
  explainOptimizedView(viewName: string): OptimizedViewExplanation;
}

// ============================================================================
// Pure-JS Deterministic Canonicalization & SHA-256 (Zero Node Built-Ins)
// ============================================================================

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const v = record[key];
    if (v !== undefined) sorted[key] = canonicalize(v);
  }
  return sorted;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function uniqueSorted(items: Iterable<string>): string[] {
  return [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

function shortHash(value: unknown): string {
  return sha256Hex(typeof value === "string" ? value : canonicalJson(value)).slice(0, 16);
}

// ============================================================================
// Expression & Column Extraction Helpers
// ============================================================================

const HEAVY_COLUMN_HINTS = new Set([
  "body",
  "content",
  "description",
  "notes",
  "internalnotes",
  "payload",
  "metadata",
  "html",
  "markdown",
  "blob",
  "hugeblob",
  "raw",
  "details",
  "auditlog",
]);

function columnWeight(col: string): number {
  return HEAVY_COLUMN_HINTS.has(col.toLowerCase()) ? 4 : 1;
}

// ============================================================================
// Lexer-Based Expression Normalization & Column Extraction (P1-41)
// ============================================================================

type ExprTokenKind = "ident" | "number" | "string" | "template" | "regex" | "punct";

interface ExprToken {
  readonly kind: ExprTokenKind;
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

const EXPR_REGEX_PRECEDING = new Set([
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
  "===",
  "!==",
  "==",
  "!=",
  "<",
  ">",
  "<=",
  ">=",
  "+",
  "-",
  "*",
  "%",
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

const EXPR_MULTI_PUNCT = [
  "===",
  "!==",
  "...",
  "&&=",
  "||=",
  "??=",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "?.",
  "++",
  "--",
  "**",
  "<<",
  ">>",
];

function isExprIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isExprIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isExprIdentStart(ch) || (c >= 48 && c <= 57);
}

function isExprWordEdge(ch: string): boolean {
  return isExprIdentPart(ch);
}

function decodeJsStringLiteral(rawQuoted: string): string {
  const quote = rawQuoted[0];
  let out = "";
  for (let i = 1; i < rawQuoted.length - 1; i++) {
    const ch = rawQuoted[i]!;
    if (ch === "\\" && i + 1 < rawQuoted.length - 1) {
      const next = rawQuoted[++i]!;
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "v":
          out += "\v";
          break;
        case "0":
          out += "\0";
          break;
        case "\\":
          out += "\\";
          break;
        case "'":
          out += "'";
          break;
        case '"':
          out += '"';
          break;
        case "x": {
          const hex = rawQuoted.slice(i + 1, i + 3);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 2;
          } else {
            out += "x";
          }
          break;
        }
        case "u": {
          if (rawQuoted[i + 1] === "{") {
            const close = rawQuoted.indexOf("}", i + 2);
            if (close !== -1) {
              const hex = rawQuoted.slice(i + 2, close);
              if (/^[0-9a-fA-F]+$/.test(hex)) {
                out += String.fromCodePoint(parseInt(hex, 16));
                i = close;
                break;
              }
            }
          }
          const hex = rawQuoted.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            out += "u";
          }
          break;
        }
        default:
          out += next;
      }
      continue;
    }
    if (ch === quote) break;
    out += ch;
  }
  return out;
}

function scanTemplateLiteralEnd(input: string, start: number): number {
  const len = input.length;
  let i = start + 1;
  while (i < len) {
    const ch = input[i]!;
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && input[i + 1] === "{") {
      i += 2;
      let braceDepth = 1;
      while (i < len && braceDepth > 0) {
        const c = input[i]!;
        if (c === "/" && input[i + 1] === "/") {
          i += 2;
          while (i < len && input[i] !== "\n") i++;
          continue;
        }
        if (c === "/" && input[i + 1] === "*") {
          i += 2;
          while (i < len && !(input[i] === "*" && input[i + 1] === "/")) i++;
          if (i < len) i += 2;
          continue;
        }
        if (c === "'" || c === '"') {
          const q = c;
          i++;
          while (i < len) {
            if (input[i] === "\\" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (input[i] === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (c === "`") {
          i = scanTemplateLiteralEnd(input, i);
          continue;
        }
        if (c === "{") braceDepth++;
        else if (c === "}") braceDepth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return len;
}

function tokenizeExpr(input: string): ExprToken[] {
  const tokens: ExprToken[] = [];
  const len = input.length;
  let i = 0;

  while (i < len) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }

    // Line comment
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < len && input[i] !== "\n") i++;
      continue;
    }

    // Block comment
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) i++;
      if (i < len) i += 2;
      continue;
    }

    // Regex literal
    if (ch === "/" && input[i + 1] !== "/" && input[i + 1] !== "*") {
      const prev = tokens[tokens.length - 1];
      if (!prev || EXPR_REGEX_PRECEDING.has(prev.value)) {
        let j = i + 1;
        let inClass = false;
        let foundEnd = -1;
        while (j < len) {
          const rc = input[j]!;
          if (rc === "\n" || rc === "\r") break;
          if (rc === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]" && inClass) inClass = false;
          else if (rc === "/" && !inClass) {
            foundEnd = j;
            break;
          }
          j++;
        }
        if (foundEnd !== -1) {
          const start = i;
          i = foundEnd + 1;
          while (i < len && /[a-z]/i.test(input[i]!)) i++;
          const raw = input.slice(start, i);
          tokens.push({ kind: "regex", value: raw, raw, start, end: i });
          continue;
        }
      }
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const sc = input[i]!;
        if (sc === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sc === quote) {
          i++;
          break;
        }
        i++;
      }
      const raw = input.slice(start, i);
      const value = decodeJsStringLiteral(raw);
      tokens.push({ kind: "string", value, raw, start, end: i });
      continue;
    }

    // Template literal
    if (ch === "`") {
      const start = i;
      i = scanTemplateLiteralEnd(input, start);
      const raw = input.slice(start, i);
      tokens.push({ kind: "template", value: raw, raw, start, end: i });
      continue;
    }

    // Number literal
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < len && input[i + 1]! >= "0" && input[i + 1]! <= "9")) {
      const start = i;
      if (ch === "0" && (input[i + 1] === "x" || input[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(input[i]!)) i++;
      } else {
        while (i < len && /[0-9_]/.test(input[i]!)) i++;
        if (input[i] === "." && i + 1 < len && /[0-9]/.test(input[i + 1]!)) {
          i++;
          while (i < len && /[0-9_]/.test(input[i]!)) i++;
        }
        if (input[i] === "e" || input[i] === "E") {
          i++;
          if (input[i] === "+" || input[i] === "-") i++;
          while (i < len && /[0-9_]/.test(input[i]!)) i++;
        }
      }
      const raw = input.slice(start, i);
      tokens.push({ kind: "number", value: raw, raw, start, end: i });
      continue;
    }

    // Identifier
    if (isExprIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isExprIdentPart(input[i]!)) i++;
      const raw = input.slice(start, i);
      tokens.push({ kind: "ident", value: raw, raw, start, end: i });
      continue;
    }

    // Multi-char punctuation
    let matchedMulti: string | undefined;
    for (const mp of EXPR_MULTI_PUNCT) {
      if (input.startsWith(mp, i)) {
        matchedMulti = mp;
        break;
      }
    }
    if (matchedMulti) {
      const start = i;
      i += matchedMulti.length;
      tokens.push({ kind: "punct", value: matchedMulti, raw: matchedMulti, start, end: i });
      continue;
    }

    // Single-char punctuation
    tokens.push({ kind: "punct", value: ch, raw: ch, start: i, end: i + 1 });
    i++;
  }

  return tokens;
}

const NON_COLUMN_ROOT_ALIASES = new Set([
  "Math",
  "Object",
  "Array",
  "Number",
  "String",
  "Boolean",
  "JSON",
  "Date",
  "param",
  "params",
  "$params",
]);

const NON_COLUMN_METHODS = new Set([
  "length",
  "includes",
  "toLowerCase",
  "toUpperCase",
  "trim",
  "startsWith",
  "endsWith",
  "keys",
  "values",
  "count",
]);

function extractColumnRefsFromExpr(expr: string): Array<{ readonly alias?: string; readonly column: string }> {
  const out: Array<{ readonly alias?: string; readonly column: string }> = [];
  const seen = new Set<string>();
  const tokens = tokenizeExpr(expr);
  for (let i = 0; i < tokens.length - 2; i++) {
    const obj = tokens[i]!;
    const dot = tokens[i + 1]!;
    const prop = tokens[i + 2]!;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (
      obj.kind === "ident" &&
      (dot.value === "." || dot.value === "?.") &&
      prop.kind === "ident" &&
      prev?.value !== "." &&
      prev?.value !== "?."
    ) {
      const alias = obj.value;
      const col = prop.value;
      if (NON_COLUMN_ROOT_ALIASES.has(alias) || NON_COLUMN_METHODS.has(col)) continue;
      const key = `${alias}.${col}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ alias, column: col });
      }
    }
  }
  return out;
}

function parseIncludeOnKeys(
  inc: IncludeMetadata,
  rootTableName?: string,
): { readonly parentKey: string; readonly foreignKey: string } {
  const defaultFk = rootTableName
    ? `${rootTableName.replace(/s$/, "")}Id`
    : "parentId";
  if (!inc.on) return { parentKey: "id", foreignKey: defaultFk };
  const m = inc.on.match(/^\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*=>([\s\S]+)$/);
  if (!m) return { parentKey: "id", foreignKey: defaultFk };
  const parentParam = m[1]!;
  const childParam = m[2]!;
  const body = m[3]!;
  let parentKey = "id";
  let foreignKey = defaultFk;
  const refs = extractColumnRefsFromExpr(body);
  for (const r of refs) {
    if (r.alias === parentParam) parentKey = r.column;
    else if (r.alias === childParam) foreignKey = r.column;
  }
  return { parentKey, foreignKey };
}

function findMatchingExprClose(tokens: readonly ExprToken[], openIdx: number): number {
  const open = tokens[openIdx]?.value;
  const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : "";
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

function splitExprTokensByComma(
  tokens: readonly ExprToken[],
  start: number,
  end: number,
): Array<{ readonly start: number; readonly end: number }> {
  const out: Array<{ readonly start: number; readonly end: number }> = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i++) {
    const v = tokens[i]!.value;
    if (v === "(" || v === "[" || v === "{") depth++;
    else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && v === ",") {
      if (i > segStart) out.push({ start: segStart, end: i });
      segStart = i + 1;
    }
  }
  if (end > segStart) out.push({ start: segStart, end });
  return out;
}

function normalizeTemplateLiteralWithAliases(
  rawTemplate: string,
  aliasMap: ReadonlyMap<string, string>,
  fallbackRootMode: boolean,
): string {
  // Preserve every static quasi character verbatim while normalizing `${...}` interpolations
  const len = rawTemplate.length;
  let out = "`";
  let i = 1;
  while (i < len - 1) {
    const ch = rawTemplate[i]!;
    if (ch === "\\" && i + 1 < len - 1) {
      out += ch + rawTemplate[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "$" && rawTemplate[i + 1] === "{") {
      const exprStart = i + 2;
      i = exprStart;
      let braceDepth = 1;
      while (i < len - 1 && braceDepth > 0) {
        const c = rawTemplate[i]!;
        if (c === "/" && rawTemplate[i + 1] === "/") {
          i += 2;
          while (i < len - 1 && rawTemplate[i] !== "\n") i++;
          continue;
        }
        if (c === "/" && rawTemplate[i + 1] === "*") {
          i += 2;
          while (i < len - 1 && !(rawTemplate[i] === "*" && rawTemplate[i + 1] === "/")) i++;
          if (i < len - 1) i += 2;
          continue;
        }
        if (c === "'" || c === '"') {
          const q = c;
          i++;
          while (i < len - 1) {
            if (rawTemplate[i] === "\\" && i + 1 < len - 1) {
              i += 2;
              continue;
            }
            if (rawTemplate[i] === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (c === "`") {
          i = scanTemplateLiteralEnd(rawTemplate, i);
          continue;
        }
        if (c === "{") braceDepth++;
        else if (c === "}") braceDepth--;
        if (braceDepth > 0) i++;
      }
      const innerRaw = rawTemplate.slice(exprStart, i);
      const innerTokens = tokenizeExpr(innerRaw);
      const normalizedInner = renderNormalizedTokens(
        innerTokens,
        0,
        innerTokens.length,
        aliasMap,
        fallbackRootMode,
      );
      out += "${" + normalizedInner + "}";
      if (rawTemplate[i] === "}") i++;
      continue;
    }
    out += ch;
    i++;
  }
  out += "`";
  return out;
}

function renderNormalizedTokens(
  tokens: readonly ExprToken[],
  start: number,
  end: number,
  aliasMap: ReadonlyMap<string, string>,
  fallbackRootMode: boolean,
): string {
  const parts: string[] = [];
  for (let k = start; k < end; k++) {
    const tok = tokens[k]!;
    let text: string;
    if (tok.kind === "string") {
      // Preserve literal string value verbatim (never collapsing whitespace inside strings)
      text = JSON.stringify(tok.value);
    } else if (tok.kind === "template") {
      text = normalizeTemplateLiteralWithAliases(tok.raw, aliasMap, fallbackRootMode);
    } else if (tok.kind === "regex") {
      text = tok.raw;
    } else if (tok.kind === "ident") {
      const prev = k > start ? tokens[k - 1] : undefined;
      const next = k + 1 < end ? tokens[k + 1] : undefined;
      const isMemberProp = prev?.value === "." || prev?.value === "?.";
      const isObjKey =
        next?.value === ":" &&
        (prev?.value === "{" || prev?.value === ",");
      if (!isMemberProp && !isObjKey && aliasMap.has(tok.value)) {
        text = aliasMap.get(tok.value)!;
      } else if (
        fallbackRootMode &&
        !isMemberProp &&
        !isObjKey &&
        (next?.value === "." || next?.value === "?.") &&
        k + 2 < end &&
        tokens[k + 2]?.kind === "ident" &&
        !NON_COLUMN_ROOT_ALIASES.has(tok.value)
      ) {
        text = "$";
      } else {
        text = tok.value;
      }
    } else {
      text = tok.value;
    }

    if (parts.length > 0 && text.length > 0) {
      const prevText = parts[parts.length - 1]!;
      const lastChar = prevText[prevText.length - 1]!;
      const firstChar = text[0]!;
      if (
        (isExprWordEdge(lastChar) && isExprWordEdge(firstChar)) ||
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

function normalizeExprAliases(expr: string, joined = false): string {
  const tokens = tokenizeExpr(expr);
  if (tokens.length === 0) return "";

  // Find top-level arrow `=>`
  let arrowIdx = -1;
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i]!.value;
    if (v === "(" || v === "[" || v === "{") depth++;
    else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && v === "=>") {
      arrowIdx = i;
      break;
    }
  }

  const aliasMap = new Map<string, string>();
  let bodyStart = 0;
  let bodyEnd = tokens.length;
  let fallbackRootMode = false;

  if (arrowIdx !== -1) {
    let pStart = 0;
    let pEnd = arrowIdx;
    if (tokens[pStart]?.value === "(" && findMatchingExprClose(tokens, pStart) === pEnd - 1) {
      pStart++;
      pEnd--;
    }
    const params = splitExprTokensByComma(tokens, pStart, pEnd);
    const firstParam = params[0];
    if (firstParam) {
      if (tokens[firstParam.start]?.value === "{") {
        const objClose = findMatchingExprClose(tokens, firstParam.start);
        if (objClose !== -1 && objClose < firstParam.end) {
          const entries = splitExprTokensByComma(tokens, firstParam.start + 1, objClose);
          const bindings: Array<{ readonly key: string; readonly local: string }> = [];
          for (const ent of entries) {
            const keyTok = tokens[ent.start];
            if (!keyTok || keyTok.kind !== "ident") continue;
            if (tokens[ent.start + 1]?.value === ":" && tokens[ent.start + 2]?.kind === "ident") {
              bindings.push({ key: keyTok.value, local: tokens[ent.start + 2]!.value });
            } else {
              bindings.push({ key: keyTok.value, local: keyTok.value });
            }
          }
          if (!joined && bindings.length === 1) {
            const b = bindings[0]!;
            if (b.local !== "params" && b.local !== "$params") {
              aliasMap.set(b.local, "$");
            }
          } else {
            for (const b of bindings) {
              if (b.local !== "params" && b.local !== "$params") {
                aliasMap.set(b.local, b.key);
              }
            }
          }
        }
        // Optional second param (e.g. `({ issues: i }, p) => ...`)
        const secondParam = params[1];
        if (secondParam && tokens[secondParam.start]?.kind === "ident") {
          aliasMap.set(tokens[secondParam.start]!.value, "$params");
        }
      } else if (tokens[firstParam.start]?.kind === "ident") {
        const firstIdent = tokens[firstParam.start]!.value;
        const secondParam = params[1];
        const secondIdent =
          secondParam && tokens[secondParam.start]?.kind === "ident"
            ? tokens[secondParam.start]!.value
            : undefined;
        if (params.length === 1) {
          if (firstIdent !== "params" && firstIdent !== "$params") {
            aliasMap.set(firstIdent, "$");
          }
        } else if (secondIdent === "params" || secondIdent === "$params") {
          if (firstIdent !== "params" && firstIdent !== "$params") {
            aliasMap.set(firstIdent, "$");
          }
          aliasMap.set(secondIdent, "$params");
        } else {
          // Positional multi-param callback (e.g. `(parent, child) => ...`)
          params.forEach((ps, idx) => {
            const idTok = tokens[ps.start];
            if (idTok?.kind === "ident" && idTok.value !== "params" && idTok.value !== "$params") {
              aliasMap.set(idTok.value, `$${idx}`);
            }
          });
        }
      }
    }

    bodyStart = arrowIdx + 1;
    // Unwrap `{ return <expr>; }` block bodies cleanly
    if (
      tokens[bodyStart]?.value === "{" &&
      findMatchingExprClose(tokens, bodyStart) === bodyEnd - 1 &&
      tokens[bodyStart + 1]?.kind === "ident" &&
      tokens[bodyStart + 1]?.value === "return"
    ) {
      bodyStart += 2;
      bodyEnd -= 1;
      if (bodyEnd > bodyStart && tokens[bodyEnd - 1]?.value === ";") {
        bodyEnd -= 1;
      }
    }
  } else {
    fallbackRootMode = true;
  }

  return renderNormalizedTokens(tokens, bodyStart, bodyEnd, aliasMap, fallbackRootMode);
}

function splitTopLevelConjuncts(expr: string): string[] {
  const s = stripOuterParens(expr.trim());
  // Unwrap `and(a, b, ...)`
  if (/^and\s*\(/.test(s) && s.endsWith(")")) {
    const innerStart = s.indexOf("(") + 1;
    const inner = s.slice(innerStart, -1);
    const args = splitTopLevelByDelim(inner, ",");
    return args.flatMap((a) => splitTopLevelConjuncts(a));
  }
  const parts = splitTopLevelByDelim(s, "&&");
  if (parts.length > 1) return parts.flatMap((p) => splitTopLevelConjuncts(p));
  return s.length > 0 ? [s] : [];
}

function splitTopLevelByDelim(input: string, delim: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  const len = input.length;
  for (let i = 0; i < len; i++) {
    const ch = input[i]!;
    // Line comment
    if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < len && input[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < len && !(input[i] === "*" && input[i + 1] === "/")) i++;
      if (i < len) i++;
      continue;
    }
    // String literal
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len) {
        if (input[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (input[i] === q) break;
        i++;
      }
      continue;
    }
    // Template literal
    if (ch === "`") {
      i = scanTemplateLiteralEnd(input, i) - 1;
      continue;
    }
    // Regex literal
    if (ch === "/" && input[i + 1] !== "/" && input[i + 1] !== "*") {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && /\s/.test(input[prevIdx]!)) prevIdx--;
      const prevCh = prevIdx >= 0 ? input[prevIdx]! : "";
      if (prevIdx < 0 || "([,{:;!&|=?+-*%<>".includes(prevCh)) {
        let j = i + 1;
        let inClass = false;
        let foundEnd = -1;
        while (j < len) {
          const rc = input[j]!;
          if (rc === "\n" || rc === "\r") break;
          if (rc === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]" && inClass) inClass = false;
          else if (rc === "/" && !inClass) {
            foundEnd = j;
            break;
          }
          j++;
        }
        if (foundEnd !== -1) {
          i = foundEnd;
          while (i + 1 < len && /[a-z]/i.test(input[i + 1]!)) i++;
          continue;
        }
      }
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && input.slice(i, i + delim.length) === delim) {
      out.push(input.slice(start, i).trim());
      i += delim.length - 1;
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

// ============================================================================
// Pure Expression Parser for Safe Predicate Pushdown (Pass 4)
// ============================================================================

interface ParsedFilterCallback {
  readonly rowParam: string;
  readonly ctxParam?: string;
  /** Maps local alias identifier -> original property/state name (e.g. `{ filters: f }` -> `f -> filters`). */
  readonly ctxDestructured: ReadonlyMap<string, string>;
  readonly body: string;
}

function stripTopLevelTypeAnnotation(param: string): string {
  const s = param.trim();
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === ":") {
      return s.slice(0, i).trim();
    }
  }
  return s;
}

function parseFilterCallbackSource(source: string): ParsedFilterCallback | undefined {
  const trimmed = source.trim();
  const arrowIdx = findTopLevelArrow(trimmed);
  if (arrowIdx === -1) return undefined;
  let paramPart = trimmed.slice(0, arrowIdx).trim();
  let body = trimmed.slice(arrowIdx + 2).trim();
  if (body.startsWith("{") && body.endsWith("}")) {
    const inner = body.slice(1, -1).trim();
    const retMatch = inner.match(/^return\s+([\s\S]+?);?$/);
    if (!retMatch) return undefined;
    body = retMatch[1]!.trim();
  }
  if (paramPart.startsWith("(") && paramPart.endsWith(")")) {
    paramPart = paramPart.slice(1, -1).trim();
  }
  const params = splitTopLevelByDelim(paramPart, ",");
  if (params.length === 0) return undefined;
  const rowRaw = stripTopLevelTypeAnnotation(params[0]!);
  if (!/^[A-Za-z_$][\w$]*$/.test(rowRaw)) return undefined;

  let ctxParam: string | undefined;
  const ctxDestructured = new Map<string, string>();
  if (params[1]) {
    const ctxRaw = stripTopLevelTypeAnnotation(params[1]!);
    if (ctxRaw.startsWith("{") && ctxRaw.endsWith("}")) {
      const inner = ctxRaw.slice(1, -1);
      for (const entry of splitTopLevelByDelim(inner, ",")) {
        const colon = entry.indexOf(":");
        const propName = (colon !== -1 ? entry.slice(0, colon) : entry).replace(/=[\s\S]*$/, "").trim();
        const localAlias = (colon !== -1 ? entry.slice(colon + 1) : entry).replace(/=[\s\S]*$/, "").trim();
        if (/^[A-Za-z_$][\w$]*$/.test(localAlias)) {
          ctxDestructured.set(
            localAlias,
            /^[A-Za-z_$][\w$]*$/.test(propName) ? propName : localAlias,
          );
        }
      }
    } else if (/^[A-Za-z_$][\w$]*$/.test(ctxRaw)) {
      ctxParam = ctxRaw;
    }
  }
  return { rowParam: rowRaw, ctxParam, ctxDestructured, body };
}

function findTopLevelArrow(s: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length - 1; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === "=" && s[i + 1] === ">") return i;
  }
  return -1;
}

function stripOuterParens(expr: string): string {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let quote: string | null = null;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (quote) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth--;
      if (depth === 0 && i < s.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function parseJsonLiteral(expr: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const s = stripOuterParens(expr);
  if (s === "true") return { ok: true, value: true };
  if (s === "false") return { ok: true, value: false };
  if (s === "null") return { ok: true, value: null };
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(s)) return { ok: true, value: Number(s) };
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return { ok: true, value: decodeJsStringLiteral(s) };
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const items = splitTopLevelByDelim(s.slice(1, -1), ",");
    const values: unknown[] = [];
    for (const item of items) {
      if (item.length === 0) continue;
      const parsed = parseJsonLiteral(item);
      if (!parsed.ok) return { ok: false };
      values.push(parsed.value);
    }
    return { ok: true, value: values };
  }
  return { ok: false };
}

function flipComparisonOp(
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte",
): "eq" | "neq" | "gt" | "gte" | "lt" | "lte" {
  switch (op) {
    case "gt":
      return "lt";
    case "gte":
      return "lte";
    case "lt":
      return "gt";
    case "lte":
      return "gte";
    default:
      return op;
  }
}

interface PredicateParseCtx {
  readonly rowParam: string;
  readonly allowedParams: ReadonlySet<string>;
  readonly localStateNames: ReadonlySet<string>;
  readonly referencedColumns: Set<string>;
  readonly referencedParams: Set<string>;
  readonly referencedLocalState: Set<string>;
}

function parseRowFieldAccess(expr: string, rowParam: string): string | undefined {
  const s = stripOuterParens(expr);
  const m = s.match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/);
  if (!m) return undefined;
  if (m[1] === rowParam || (rowParam === "$" && m[1] === "$")) return m[2]!;
  return undefined;
}

function parseParamAccess(expr: string, ctx: PredicateParseCtx): string | undefined {
  const s = stripOuterParens(expr);
  const m = s.match(/^(?:params|\$params)\.([A-Za-z_$][\w$]*)$/);
  if (m && (ctx.allowedParams.size === 0 || ctx.allowedParams.has(m[1]!))) {
    ctx.referencedParams.add(m[1]!);
    return m[1]!;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(s) && ctx.allowedParams.has(s)) {
    ctx.referencedParams.add(s);
    return s;
  }
  return undefined;
}

function parseIrPredicate(expr: string, ctx: PredicateParseCtx): PushdownPredicateIr | undefined {
  const s = stripOuterParens(expr);
  if (!s) return undefined;

  // Logical OR
  const orParts = splitTopLevelByDelim(s, "||");
  if (orParts.length > 1) {
    const args: PushdownPredicateIr[] = [];
    for (const part of orParts) {
      const sub = parseIrPredicate(part, ctx);
      if (!sub) return undefined;
      args.push(sub);
    }
    return { op: "or", args };
  }

  // Logical AND
  const andParts = splitTopLevelByDelim(s, "&&");
  if (andParts.length > 1) {
    const args: PushdownPredicateIr[] = [];
    for (const part of andParts) {
      const sub = parseIrPredicate(part, ctx);
      if (!sub) return undefined;
      args.push(sub);
    }
    return { op: "and", args };
  }

  // Functional IR forms: eq(...), neq(...), gt(...), gte(...), lt(...), lte(...), and(...), or(...), inArray(...), isNull(...), isNotNull(...)
  const fnMatch = s.match(/^(eq|neq|gt|gte|lt|lte|and|or|inArray|isNull|isNotNull)\s*\(([\s\S]+)\)$/);
  if (fnMatch) {
    const op = fnMatch[1]! as PushdownPredicateOp;
    const rawArgs = splitTopLevelByDelim(fnMatch[2]!, ",");
    if (op === "and" || op === "or") {
      if (rawArgs.length === 0) return undefined;
      const args: PushdownPredicateIr[] = [];
      for (const a of rawArgs) {
        const sub = parseIrPredicate(a, ctx);
        if (!sub) return undefined;
        args.push(sub);
      }
      return { op, args };
    }
    if (op === "isNull" || op === "isNotNull") {
      if (rawArgs.length !== 1) return undefined;
      const field = parseRowFieldAccess(rawArgs[0]!, ctx.rowParam);
      if (!field) return undefined;
      ctx.referencedColumns.add(field);
      return { op, field };
    }
    if (op === "inArray") {
      if (rawArgs.length !== 2) return undefined;
      const field = parseRowFieldAccess(rawArgs[0]!, ctx.rowParam);
      if (!field) return undefined;
      ctx.referencedColumns.add(field);
      const lit = parseJsonLiteral(rawArgs[1]!);
      if (lit.ok && Array.isArray(lit.value)) return { op: "inArray", field, values: lit.value };
      const param = parseParamAccess(rawArgs[1]!, ctx);
      if (param) return { op: "inArray", field, param };
      return undefined;
    }
    // Binary comparison
    if (rawArgs.length !== 2) return undefined;
    return parseBinaryComparison(op, rawArgs[0]!, rawArgs[1]!, ctx);
  }

  // Array literal `.includes(row.field)` -> inArray
  const incMatch = s.match(/^(\[[\s\S]*\])\s*\.\s*includes\s*\(([\s\S]+)\)$/);
  if (incMatch) {
    const arrLit = parseJsonLiteral(incMatch[1]!);
    const field = parseRowFieldAccess(incMatch[2]!, ctx.rowParam);
    if (arrLit.ok && Array.isArray(arrLit.value) && field) {
      ctx.referencedColumns.add(field);
      return { op: "inArray", field, values: arrLit.value };
    }
    return undefined;
  }

  // Infix comparisons: ===, !==, >=, <=, ==, !=, >, <
  const ops: ReadonlyArray<{ readonly token: string; readonly op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" }> = [
    { token: "===", op: "eq" },
    { token: "!==", op: "neq" },
    { token: ">=", op: "gte" },
    { token: "<=", op: "lte" },
    { token: "==", op: "eq" },
    { token: "!=", op: "neq" },
    { token: ">", op: "gt" },
    { token: "<", op: "lt" },
  ];
  for (const { token, op } of ops) {
    const parts = splitTopLevelByDelim(s, token);
    if (parts.length === 2) {
      return parseBinaryComparison(op, parts[0]!, parts[1]!, ctx);
    }
  }

  return undefined;
}

function parseBinaryComparison(
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte",
  leftRaw: string,
  rightRaw: string,
  ctx: PredicateParseCtx,
): PushdownPredicateIr | undefined {
  const leftField = parseRowFieldAccess(leftRaw, ctx.rowParam);
  const rightField = parseRowFieldAccess(rightRaw, ctx.rowParam);
  if (leftField && !rightField) {
    ctx.referencedColumns.add(leftField);
    const lit = parseJsonLiteral(rightRaw);
    if (lit.ok) {
      if (lit.value === null && op === "eq") return { op: "isNull", field: leftField };
      if (lit.value === null && op === "neq") return { op: "isNotNull", field: leftField };
      return { op, field: leftField, value: lit.value };
    }
    const param = parseParamAccess(rightRaw, ctx);
    if (param) return { op, field: leftField, param };
    return undefined;
  }
  if (rightField && !leftField) {
    ctx.referencedColumns.add(rightField);
    const flipped = flipComparisonOp(op);
    const lit = parseJsonLiteral(leftRaw);
    if (lit.ok) {
      if (lit.value === null && flipped === "eq") return { op: "isNull", field: rightField };
      if (lit.value === null && flipped === "neq") return { op: "isNotNull", field: rightField };
      return { op: flipped, field: rightField, value: lit.value };
    }
    const param = parseParamAccess(leftRaw, ctx);
    if (param) return { op: flipped, field: rightField, param };
    return undefined;
  }
  return undefined;
}

// ============================================================================
// Graph Helpers & Built-in Field Demand Extraction
// ============================================================================

function findRootServerTable(
  view: ApplicationNode,
  tablesByName: ReadonlyMap<string, ApplicationNode>,
): string | undefined {
  // P1-47: Honor explicit `.from()` rootTable before falling back to table lists
  const explicitRoot = view.metadata.rootTable;
  if (typeof explicitRoot === "string" && explicitRoot.length > 0) {
    const tbl = tablesByName.get(explicitRoot);
    if (tbl && tbl.kind === "table") return tbl.name;
    if (!tbl) return explicitRoot;
  }
  const candidates: string[] = [];
  if (Array.isArray(view.metadata.from)) candidates.push(...view.metadata.from);
  if (view.metadata.tables) candidates.push(...view.metadata.tables);
  for (const name of candidates) {
    const tbl = tablesByName.get(name);
    if (tbl && tbl.kind === "table") return tbl.name;
  }
  return candidates[0];
}

function getTableColumns(tableNode: ApplicationNode | undefined): string[] {
  if (!tableNode?.metadata.fields) return [];
  return tableNode.metadata.fields.map((f) => f.name);
}

function getTablePrivateColumns(tableNode: ApplicationNode | undefined): Set<string> {
  const priv = new Set<string>();
  if (!tableNode) return priv;
  for (const col of tableNode.metadata.publish?.private ?? []) priv.add(col);
  for (const f of tableNode.metadata.fields ?? []) {
    if (f.private || f.publish === "private") priv.add(f.name);
  }
  return priv;
}

function collectMandatoryColumnsForView(
  view: ApplicationNode,
  tablesByName: ReadonlyMap<string, ApplicationNode>,
): Map<string, Set<string>> {
  const mandatory = new Map<string, Set<string>>();
  const add = (tableName: string | undefined, col: string | undefined) => {
    if (!tableName || !col) return;
    let set = mandatory.get(tableName);
    if (!set) mandatory.set(tableName, (set = new Set()));
    set.add(col);
  };

  const rootTable = findRootServerTable(view, tablesByName);
  const viewTables = new Set<string>(view.metadata.tables ?? []);
  if (rootTable) viewTables.add(rootTable);
  for (const inc of view.metadata.includes ?? []) {
    if (inc.targetTable) viewTables.add(inc.targetTable);
  }

  for (const tName of viewTables) {
    const tbl = tablesByName.get(tName);
    if (!tbl || tbl.kind !== "table") continue;
    const keyCol = tbl.metadata.key ?? tbl.metadata.fields?.find((f) => f.primaryKey)?.name ?? "id";
    add(tName, keyCol);
    const verCol = (tbl.metadata as Record<string, unknown>).versionColumn;
    if (typeof verCol === "string" && verCol.length > 0) add(tName, verCol);
    const authFields = (tbl.metadata as Record<string, unknown>).authorizeFields;
    if (Array.isArray(authFields)) {
      for (const f of authFields) if (typeof f === "string") add(tName, f);
    }
    const scopeFields = (tbl.metadata as Record<string, unknown>).scopeFields;
    if (Array.isArray(scopeFields)) {
      for (const f of scopeFields) if (typeof f === "string") add(tName, f);
    }
  }

  const resolveTableForColumn = (alias: string | undefined, col: string): string | undefined => {
    if (alias && tablesByName.has(alias) && viewTables.has(alias)) return alias;
    // Match against declared fields of view's tables
    for (const tName of viewTables) {
      const tbl = tablesByName.get(tName);
      if (tbl?.metadata.fields?.some((f) => f.name === col)) return tName;
    }
    return rootTable;
  };

  const scanExprList = (exprs: readonly string[] | undefined) => {
    if (!exprs) return;
    for (const expr of exprs) {
      const refs = extractColumnRefsFromExpr(expr);
      if (refs.length > 0) {
        for (const r of refs) {
          add(resolveTableForColumn(r.alias, r.column), r.column);
        }
      } else if (/^[A-Za-z_$][\w$]*$/.test(expr.trim())) {
        add(resolveTableForColumn(undefined, expr.trim()), expr.trim());
      }
    }
  };

  scanExprList(view.metadata.where);
  scanExprList(view.metadata.orderBy);
  scanExprList(view.metadata.groupBy);
  scanExprList(view.metadata.aggregates);
  scanExprList(view.metadata.joins);
  scanExprList(
    (view.metadata.joinDescriptors ?? [])
      .map((j) => j.on)
      .filter((o): o is string => typeof o === "string" && o.length > 0),
  );

  const deps = view.metadata.fieldDependencies;
  if (deps) {
    for (const list of [
      deps.membership,
      deps.ordering,
      deps.grouping,
      deps.authorization,
      deps.reconciliation,
    ]) {
      if (!list) continue;
      for (const col of list) add(resolveTableForColumn(undefined, col), col);
    }
  }

  // Include join correlation keys
  for (const inc of view.metadata.includes ?? []) {
    const { parentKey, foreignKey } = parseIncludeOnKeys(inc, rootTable);
    add(rootTable, parentKey);
    if (inc.targetTable) {
      add(inc.targetTable, foreignKey);
      const childTbl = tablesByName.get(inc.targetTable);
      if (childTbl) {
        add(
          inc.targetTable,
          childTbl.metadata.key ?? childTbl.metadata.fields?.find((f) => f.primaryKey)?.name ?? "id",
        );
      }
    }
  }

  return mandatory;
}

function extractBuiltInDemands(graph: ApplicationGraph): FieldDemand[] {
  const demands: FieldDemand[] = [];
  const viewNodesById = new Map<string, ApplicationNode>();
  const viewNodesByName = new Map<string, ApplicationNode>();
  for (const n of graph.nodes) {
    if (n.kind === "view" || n.kind === "derivedView" || n.kind === "derivedValue") {
      viewNodesById.set(n.id, n);
      viewNodesByName.set(n.name, n);
    }
  }

  // 1. From derivedView / derivedValue metadata
  for (const node of graph.nodes) {
    if (node.kind === "derivedView") {
      const parentName = typeof node.metadata.from === "string" ? node.metadata.from : undefined;
      if (!parentName) continue;
      const metaAny = node.metadata as Record<string, unknown>;
      const opaqueReason = typeof metaAny.derivedOpaqueReason === "string" ? metaAny.derivedOpaqueReason : undefined;
      const reads = Array.isArray(metaAny.derivedRowFieldReads)
        ? (metaAny.derivedRowFieldReads as readonly string[])
        : [];
      const includeReads = Array.isArray(metaAny.derivedIncludeReads)
        ? (metaAny.derivedIncludeReads as readonly FieldDemandInclude[])
        : undefined;

      if (opaqueReason) {
        demands.push({
          consumerId: node.id,
          consumerKind: "derivedView",
          viewName: parentName,
          columns: "*",
          reasons: ["filter", "map"],
          confidence: "proven",
          sourceSpan: node.sourceSpan,
          wideningReason: opaqueReason,
        });
      } else if (reads.length > 0 || (includeReads && includeReads.length > 0)) {
        demands.push({
          consumerId: node.id,
          consumerKind: "derivedView",
          viewName: parentName,
          columns: uniqueSorted(reads),
          ...(includeReads && includeReads.length > 0 ? { includeFields: includeReads } : {}),
          reasons: [
            ...(node.metadata.filter ? ["filter"] : []),
            ...(node.metadata.map ? ["map"] : []),
          ],
          confidence: "proven",
          sourceSpan: node.sourceSpan,
        });
      }
    } else if (node.kind === "derivedValue") {
      const fromList = Array.isArray(node.metadata.from)
        ? node.metadata.from
        : typeof node.metadata.from === "string"
          ? [node.metadata.from]
          : [];
      const metaAny = node.metadata as Record<string, unknown>;
      const opaqueReason = typeof metaAny.derivedOpaqueReason === "string" ? metaAny.derivedOpaqueReason : undefined;
      const reads = Array.isArray(metaAny.derivedRowFieldReads)
        ? (metaAny.derivedRowFieldReads as readonly string[])
        : [];
      for (const target of fromList) {
        if (opaqueReason) {
          demands.push({
            consumerId: node.id,
            consumerKind: "derivedValue",
            viewName: target,
            columns: "*",
            reasons: ["map"],
            confidence: "inferred",
            sourceSpan: node.sourceSpan,
            wideningReason: opaqueReason,
          });
        } else if (reads.length > 0) {
          demands.push({
            consumerId: node.id,
            consumerKind: "derivedValue",
            viewName: target,
            columns: uniqueSorted(reads),
            reasons: ["map"],
            confidence: "inferred",
            sourceSpan: node.sourceSpan,
          });
        }
      }
    } else if (node.kind === "surface") {
      const metaAny = node.metadata as Record<string, unknown>;
      const surfaceDemands = metaAny.surfaceDemands as
        | readonly {
            readonly viewName: string;
            readonly columns: readonly string[] | "*";
            readonly includeFields?: readonly FieldDemandInclude[];
            readonly wideningReason?: string;
            readonly sourceSpan?: SourceSpan;
          }[]
        | undefined;
      if (Array.isArray(surfaceDemands)) {
        for (const sd of surfaceDemands) {
          demands.push({
            consumerId: node.id,
            consumerKind: "surface",
            viewName: sd.viewName,
            columns: sd.columns,
            ...(sd.includeFields && sd.includeFields.length > 0
              ? { includeFields: sd.includeFields }
              : {}),
            reasons: ["render"],
            confidence: sd.columns === "*" ? "inferred" : "proven",
            sourceSpan: sd.sourceSpan ?? node.sourceSpan,
            ...(sd.wideningReason ? { wideningReason: sd.wideningReason } : {}),
          });
        }
      }
    }
  }

  // 2. Fold UIVM202 count-only include evidence from graph diagnostics into inferred demands
  for (const diag of graph.diagnostics) {
    if (diag.code === "UIVM202" && !diag.suppressed) {
      const ownerName = String(diag.evidence.owner ?? "");
      const includeField = String(diag.evidence.includeField ?? "");
      if (!includeField) continue;
      // Find views using this fragment or directly matching ownerName
      for (const v of viewNodesByName.values()) {
        if (v.kind !== "view") continue;
        const hasInc = (v.metadata.includes ?? []).some((inc) => inc.field === includeField);
        if (!hasInc) continue;
        if (v.name === ownerName || ownerName.endsWith("Fragment") || ownerName.endsWith("Frag")) {
          demands.push({
            consumerId: `diagnostic:UIVM202:${v.name}:${includeField}`,
            consumerKind: "surface",
            viewName: v.name,
            columns: [],
            includeFields: [{ field: includeField, columns: "count-only" }],
            reasons: ["include-count-only"],
            confidence: "inferred",
            sourceSpan: diag.relatedSites?.[0] ?? diag.sourceSpan,
          });
        }
      }
    }
  }

  return demands;
}

// ============================================================================
// Pass 5: PGO Trace Normalization & Analysis
// ============================================================================

interface NormalizedTraceStats {
  readonly report: TraceProfileReport;
  readonly rawEvents: readonly TraceEventLike[];
}

function normalizeTraceInput(
  trace: OptimizeApplicationOptions["trace"],
): NormalizedTraceStats | undefined {
  if (!trace) return undefined;
  if (
    !Array.isArray(trace) &&
    typeof trace === "object" &&
    "definitions" in trace &&
    "byKind" in trace &&
    "durationMs" in trace
  ) {
    return { report: trace as TraceProfileReport, rawEvents: [] };
  }
  const rawEvents: TraceEventLike[] = Array.isArray(trace)
    ? [...trace]
    : Array.isArray((trace as { events?: unknown }).events)
      ? [...((trace as { events: readonly TraceEventLike[] }).events)]
      : [];

  const byKind: Record<string, number> = {};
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
  let totalBytes = 0;
  let totalRowsIn = 0;
  let totalRowsOut = 0;
  const durations: number[] = [];

  for (const ev of rawEvents) {
    if (!ev || typeof ev !== "object" || typeof ev.kind !== "string") continue;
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

    const defId = ev.definitionId || "(unknown)";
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
    if (ev.kind === "bind" || ev.kind === "subscribe" || ev.kind === "prefetch") cur.binds++;
    if (ev.kind === "dispose" || ev.kind === "unsubscribe") cur.disposes++;
    defs.set(defId, cur);
  }

  durations.sort((a, b) => a - b);
  const totalDur = durations.reduce((acc, v) => acc + v, 0);
  const pct = (p: number) =>
    durations.length === 0
      ? 0
      : durations[Math.min(durations.length - 1, Math.max(0, Math.ceil((p / 100) * durations.length) - 1))]!;

  const definitions: Record<string, TraceProfileReport["definitions"][string]> = {};
  for (const [k, d] of defs) {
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

  return {
    rawEvents,
    report: {
      version: 1,
      totalEvents: rawEvents.length,
      malformedEvents: 0,
      gapDetected: false,
      droppedCount: 0,
      sequenceGaps: [],
      byKind,
      totalBytes,
      totalRowsIn,
      totalRowsOut,
      durationMs: {
        total: Number(totalDur.toFixed(3)),
        count: durations.length,
        avg: durations.length > 0 ? Number((totalDur / durations.length).toFixed(3)) : 0,
        p50: Number(pct(50).toFixed(3)),
        p95: Number(pct(95).toFixed(3)),
        max: durations.length > 0 ? Number(durations[durations.length - 1]!.toFixed(3)) : 0,
      },
      definitions,
    },
  };
}

function stripDefinitionPrefix(defId: string): string {
  const idx = defId.indexOf(":");
  if (idx !== -1) {
    const prefix = defId.slice(0, idx);
    if (
      prefix === "view" ||
      prefix === "derivedView" ||
      prefix === "derivedValue" ||
      prefix === "cut"
    ) {
      return defId.slice(idx + 1);
    }
  }
  return defId;
}

// ============================================================================
// Core Optimizer Pipeline (`optimizeApplication` & `buildCompiledPlanBundle`)
// ============================================================================

export function optimizeApplication(options: OptimizeApplicationOptions): OptimizeApplicationResult {
  const { graph } = options;
  const enableProjectionPruning = options.enableProjectionPruning !== false;
  const enableCutMerging = options.enableCutMerging !== false;
  const enableRelCountRewrite = options.enableRelCountRewrite !== false;
  const enablePredicatePushdown = options.enablePredicatePushdown !== false;
  const enablePgo = options.enablePgo !== false;

  const tablesByName = new Map<string, ApplicationNode>();
  const viewsByName = new Map<string, ApplicationNode>();
  const nodesById = new Map<string, ApplicationNode>();
  const surfacesByName = new Map<string, ApplicationNode>();
  const routesByName = new Map<string, ApplicationNode>();
  const routers: ApplicationNode[] = [];

  for (const node of graph.nodes) {
    nodesById.set(node.id, node);
    if (node.kind === "table") tablesByName.set(node.name, node);
    else if (node.kind === "view" || node.kind === "derivedView" || node.kind === "derivedValue") {
      viewsByName.set(node.name, node);
    } else if (node.kind === "surface") surfacesByName.set(node.name, node);
    else if (node.kind === "route") routesByName.set(node.name, node);
    else if (node.kind === "router") routers.push(node);
  }

  const diagnostics: CompilerDiagnostic[] = [];

  // --------------------------------------------------------------------------
  // PASS 1: Whole-App Fixpoint Field Demand Propagation & Projection Pruning
  // --------------------------------------------------------------------------
  const allDemands: FieldDemand[] = [
    ...extractBuiltInDemands(graph),
    ...(options.externalDemands ?? []),
  ];

  // Track demands per view
  interface ViewDemandState {
    widened: boolean;
    culprits: WideningCulprit[];
    columns: Set<string>;
    tableColumns: Map<string, Set<string>>;
    includes: Map<string, { columns: Set<string> | "*" | "count-only"; hasCountOnly: boolean; hasBodyRead: boolean }>;
    demands: FieldDemand[];
    hasExplicitConsumerDemand: boolean;
  }

  const demandState = new Map<string, ViewDemandState>();
  const getState = (viewName: string): ViewDemandState => {
    let s = demandState.get(viewName);
    if (!s) {
      s = {
        widened: false,
        culprits: [],
        columns: new Set(),
        tableColumns: new Map(),
        includes: new Map(),
        demands: [],
        hasExplicitConsumerDemand: false,
      };
      demandState.set(viewName, s);
    }
    return s;
  };

  const addCulprit = (state: ViewDemandState, culprit: WideningCulprit): boolean => {
    const exists = state.culprits.some(
      (c) => c.consumerId === culprit.consumerId && c.reason === culprit.reason,
    );
    if (!exists) {
      state.culprits.push(culprit);
      state.widened = true;
      return true;
    }
    if (!state.widened) {
      state.widened = true;
      return true;
    }
    return false;
  };

  const applyDemand = (viewName: string, demand: FieldDemand): boolean => {
    const st = getState(viewName);
    let changed = false;
    if (!st.demands.includes(demand)) {
      st.demands.push(demand);
      if (!demand.consumerId.startsWith("diagnostic:")) {
        st.hasExplicitConsumerDemand = true;
      }
      changed = true;
    }
    if (demand.columns === "*") {
      const added = addCulprit(st, {
        consumerId: demand.consumerId,
        reason: demand.wideningReason ?? `Consumer "${demand.consumerId}" reads opaque '*' row fields`,
        sourceSpan: demand.sourceSpan,
      });
      if (added) changed = true;
    } else {
      for (const col of demand.columns) {
        if (!st.columns.has(col)) {
          st.columns.add(col);
          changed = true;
        }
        if (demand.tableName) {
          let tSet = st.tableColumns.get(demand.tableName);
          if (!tSet) st.tableColumns.set(demand.tableName, (tSet = new Set()));
          if (!tSet.has(col)) {
            tSet.add(col);
            changed = true;
          }
        }
      }
    }
    if (demand.includeFields) {
      for (const inc of demand.includeFields) {
        let entry = st.includes.get(inc.field);
        if (!entry) {
          entry = {
            columns: inc.columns === "*" ? "*" : inc.columns === "count-only" ? "count-only" : new Set(),
            hasCountOnly: false,
            hasBodyRead: false,
          };
          st.includes.set(inc.field, entry);
          changed = true;
        }
        if (inc.columns === "count-only") {
          if (!entry.hasCountOnly) {
            entry.hasCountOnly = true;
            changed = true;
          }
        } else if (inc.columns === "*") {
          if (!entry.hasBodyRead || entry.columns !== "*") {
            entry.hasBodyRead = true;
            entry.columns = "*";
            changed = true;
          }
        } else {
          if (!entry.hasBodyRead) {
            entry.hasBodyRead = true;
            changed = true;
          }
          if (entry.columns === "count-only") {
            entry.columns = new Set();
            changed = true;
          }
          if (entry.columns !== "*") {
            for (const c of inc.columns) {
              if (!entry.columns.has(c)) {
                entry.columns.add(c);
                changed = true;
              }
            }
          }
        }
      }
    }
    return changed;
  };

  for (const d of allDemands) {
    applyDemand(d.viewName, d);
  }

  // Check for opaque authorize/scope on tables referenced by views
  for (const view of viewsByName.values()) {
    if (view.kind !== "view") continue;
    for (const tName of view.metadata.tables ?? []) {
      const tbl = tablesByName.get(tName);
      if (!tbl) continue;
      const tMeta = tbl.metadata as Record<string, unknown>;
      if (tMeta.authorizeOpaque === true || tMeta.scopeOpaque === true) {
        const which = tMeta.scopeOpaque === true ? "scope" : "authorize";
        const st = getState(view.name);
        addCulprit(st, {
          consumerId: tbl.id,
          reason: `Table "${tbl.name}" has opaque ${which} handler that may read arbitrary row columns`,
          sourceSpan: tbl.sourceSpan,
        });
      }
    }
  }

  // Check for unanalyzed surface consumers (surfaces that read a view with 0 analyzed demands anywhere)
  const externalViewNames = new Set((options.externalDemands ?? []).map((d) => d.viewName));
  const externalConsumerIds = new Set((options.externalDemands ?? []).map((d) => d.consumerId));
  for (const surface of surfacesByName.values()) {
    const surfaceViews = surface.metadata.views ?? [];
    for (const vName of surfaceViews) {
      const hasBuiltInForSurface = allDemands.some(
        (d) =>
          (d.consumerId === surface.id || d.consumerId === surface.name) && d.viewName === vName,
      );
      const hasExternalForSurfaceOrView =
        externalConsumerIds.has(surface.id) ||
        externalConsumerIds.has(surface.name) ||
        externalViewNames.has(vName);
      const metaAny = surface.metadata as Record<string, unknown>;
      const analyzedBody = metaAny.surfaceBodyAnalyzed === true;
      if (!hasBuiltInForSurface && !hasExternalForSurfaceOrView && !analyzedBody) {
        const st = getState(vName);
        addCulprit(st, {
          consumerId: surface.id,
          reason: `Surface "${surface.name}" consumes "${vName}" without statically proven field demands`,
          sourceSpan: surface.sourceSpan,
        });
      }
    }
  }

  // Fixpoint backward propagation across derivedView -> parentView and derivedValue -> fromViews
  let progress = true;
  let guard = 0;
  while (progress && guard < 64) {
    progress = false;
    guard++;
    for (const node of viewsByName.values()) {
      if (node.kind === "derivedView" && typeof node.metadata.from === "string") {
        const parentName = node.metadata.from;
        const childState = getState(node.name);
        const parentState = getState(parentName);
        const hasMap = Boolean(node.metadata.map);
        const metaAny = node.metadata as Record<string, unknown>;
        const mapAnalyzed = metaAny.derivedMapAnalyzed === true;

        if (!hasMap) {
          // Pure pass-through / filter: every downstream demand on derivedView propagates directly to parent
          if (childState.widened) {
            for (const c of childState.culprits) {
              if (addCulprit(parentState, c)) progress = true;
            }
          }
          for (const col of childState.columns) {
            if (!parentState.columns.has(col)) {
              parentState.columns.add(col);
              progress = true;
            }
          }
          for (const [incField, incInfo] of childState.includes) {
            const pInc = parentState.includes.get(incField);
            if (!pInc) {
              parentState.includes.set(incField, {
                columns:
                  incInfo.columns === "*"
                    ? "*"
                    : incInfo.columns === "count-only"
                      ? "count-only"
                      : new Set(incInfo.columns),
                hasCountOnly: incInfo.hasCountOnly,
                hasBodyRead: incInfo.hasBodyRead,
              });
              progress = true;
            } else {
              if (incInfo.hasCountOnly && !pInc.hasCountOnly) {
                pInc.hasCountOnly = true;
                progress = true;
              }
              if (incInfo.hasBodyRead && !pInc.hasBodyRead) {
                pInc.hasBodyRead = true;
                progress = true;
              }
              if (incInfo.columns === "*" && pInc.columns !== "*") {
                pInc.columns = "*";
                progress = true;
              } else if (incInfo.columns !== "*" && incInfo.columns !== "count-only") {
                if (pInc.columns === "count-only") {
                  pInc.columns = new Set();
                  progress = true;
                }
                if (pInc.columns !== "*") {
                  for (const c of incInfo.columns) {
                    if (!pInc.columns.has(c)) {
                      pInc.columns.add(c);
                      progress = true;
                    }
                  }
                }
              }
            }
          }
          if (childState.hasExplicitConsumerDemand && !parentState.hasExplicitConsumerDemand) {
            parentState.hasExplicitConsumerDemand = true;
            progress = true;
          }
        } else if (!mapAnalyzed && (childState.widened || childState.columns.size > 0)) {
          // Opaque map transform with downstream consumers -> conservatively widen parent
          if (
            addCulprit(parentState, {
              consumerId: node.id,
              reason: `Derived view "${node.name}" has an unanalyzed map() callback over "${parentName}"`,
              sourceSpan: node.sourceSpan,
            })
          ) {
            progress = true;
          }
        }
      }
    }
  }

  // Emit UIVM205 for every widened view
  for (const view of [...viewsByName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (view.kind !== "view") continue;
    const st = getState(view.name);
    if (enableProjectionPruning && st.widened) {
      const primary = st.culprits[0]!;
      diagnostics.push({
        code: "UIVM205",
        severity: "info",
        confidence: "inferred",
        message: `Projection for view "${view.name}" widened to '*' because ${primary.reason}.`,
        evidence: {
          view: view.name,
          culpritConsumer: primary.consumerId,
          wideningReason: primary.reason,
          culprits: st.culprits.map((c) => ({
            consumerId: c.consumerId,
            reason: c.reason,
          })),
        },
        sourceSpan: primary.sourceSpan ?? view.sourceSpan,
        relatedSites:
          primary.sourceSpan && primary.sourceSpan !== view.sourceSpan
            ? [view.sourceSpan]
            : undefined,
        suggestedAction: `Replace spread/dynamic property access in "${primary.consumerId}" with explicit field reads so UIVM can prune unused columns to wireProjection: "minimal".`,
      });
    }
  }

  // --------------------------------------------------------------------------
  // PASS 2: Dead `include()` Pruning & `include()` -> `relCount` Rewrite
  // --------------------------------------------------------------------------
  const relCountRewrites: RelCountRewrite[] = [];
  const prunedIncludesByView = new Map<string, string[]>();
  const relCountByView = new Map<string, RelCountRewrite[]>();

  for (const view of [...viewsByName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (view.kind !== "view") continue;
    const incs = view.metadata.includes ?? [];
    if (incs.length === 0) continue;

    const st = getState(view.name);
    const rootTable = findRootServerTable(view, tablesByName);
    const pruned: string[] = [];
    const rewrites: RelCountRewrite[] = [];

    for (const inc of incs) {
      const incDemand = st.includes.get(inc.field);
      const readDirectlyAsColumn = st.columns.has(inc.field);
      const hasCountOnly = Boolean(incDemand?.hasCountOnly);
      const hasBodyRead = Boolean(incDemand?.hasBodyRead);

      // Case A: Count-only -> pure-server relCount rewrite (UIVM206)
      if (enableRelCountRewrite && hasCountOnly && !hasBodyRead && !st.widened) {
        const { parentKey, foreignKey } = parseIncludeOnKeys(inc, rootTable);
        const childTable = inc.targetTable ?? inc.field;
        const childTblNode = tablesByName.get(childTable);
        const childCols =
          inc.projectedFields && inc.projectedFields.length > 0
            ? [...inc.projectedFields]
            : getTableColumns(childTblNode);
        const prunedChildColumns = uniqueSorted(childCols.filter((c) => c !== foreignKey));
        const totalWeight = Math.max(1, childCols.reduce((sum, c) => sum + columnWeight(c), 0));
        const prunedWeight = prunedChildColumns.reduce((sum, c) => sum + columnWeight(c), 0);
        const rewrite: RelCountRewrite = {
          viewName: view.name,
          includeField: inc.field,
          childTable,
          foreignKey,
          parentKey,
          synthesizedViewName: `__uivm_relCount_${view.name}_${inc.field}`,
          prunedChildColumns,
          estimatedWireSavingsRatio: Number(Math.min(0.98, prunedWeight / totalWeight).toFixed(3)),
        };
        rewrites.push(rewrite);
        relCountRewrites.push(rewrite);
        pruned.push(inc.field);

        diagnostics.push({
          code: "UIVM206",
          severity: "info",
          confidence: "proven",
          message: `Include "${inc.field}" on view "${view.name}" is only read for its count; rewritten to pure-server relCount cut "${rewrite.synthesizedViewName}" on "${childTable}.${foreignKey}" (pruning [${prunedChildColumns.join(", ")}]).`,
          evidence: {
            view: view.name,
            includeField: inc.field,
            childTable,
            foreignKey,
            parentKey,
            synthesizedViewName: rewrite.synthesizedViewName,
            prunedChildColumns,
          },
          sourceSpan: inc.sourceSpan ?? view.sourceSpan,
          suggestedAction: `Adopt compiledPlans on createServer() so "${inc.field}" count is served by pure-server relCount without sending child row bodies over the wire.`,
        });
        continue;
      }

      // Case B: Dead include (never read by any reachable consumer when demand is closed)
      if (
        enableProjectionPruning &&
        !st.widened &&
        st.hasExplicitConsumerDemand &&
        !incDemand &&
        !readDirectlyAsColumn
      ) {
        pruned.push(inc.field);
      }
    }

    if (pruned.length > 0) prunedIncludesByView.set(view.name, uniqueSorted(pruned));
    if (rewrites.length > 0) relCountByView.set(view.name, rewrites);
  }

  // Compute per-view initial projection plans (before Pass 3 cut merging)
  interface MutableViewPlan {
    readonly node: ApplicationNode;
    readonly rootTable?: string;
    wireProjection: "full" | "minimal";
    projectedColumns?: Record<string, readonly string[]>;
    sqlProjectedColumns?: Record<string, readonly string[]>;
    mandatoryColumns: Record<string, readonly string[]>;
    sqlMandatoryColumns: Record<string, readonly string[]>;
    prunedColumns?: Record<string, readonly string[]>;
    privateColumns?: Record<string, readonly string[]>;
    prunedIncludes?: readonly string[];
    relCountRewrites?: readonly RelCountRewrite[];
    mergedInto?: string;
    pushdownPredicates?: PushdownPredicateIr[];
    recommendedOverscan?: number;
    recommendedLimit?: number;
    widenedToStar: boolean;
    wideningCulprits: readonly WideningCulprit[];
    demands: readonly FieldDemand[];
    totalTableColumns: number;
    retainedColumnCount: number;
    prunedColumnCount: number;
    estimatedWireSavingsRatio: number;
  }

  const mutablePlans = new Map<string, MutableViewPlan>();

  for (const view of [...viewsByName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const st = getState(view.name);
    const rootTable =
      view.kind === "view" ? findRootServerTable(view, tablesByName) : undefined;
    const mandatoryMap =
      view.kind === "view" ? collectMandatoryColumnsForView(view, tablesByName) : new Map<string, Set<string>>();
    const mandatoryRecord: Record<string, readonly string[]> = {};
    const sqlMandatoryRecord: Record<string, readonly string[]> = {};
    for (const [tName, cols] of [...mandatoryMap.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const privSet = getTablePrivateColumns(tablesByName.get(tName));
      sqlMandatoryRecord[tName] = uniqueSorted(cols);
      const wireCols = uniqueSorted([...cols].filter((c) => !privSet.has(c)));
      if (wireCols.length > 0) mandatoryRecord[tName] = wireCols;
    }

    const prunedIncludes = prunedIncludesByView.get(view.name);
    const viewRelCounts = relCountByView.get(view.name);

    let wireProjection: "full" | "minimal" = "full";
    let projectedColumns: Record<string, readonly string[]> | undefined;
    let sqlProjectedColumns: Record<string, readonly string[]> | undefined;
    let prunedColumns: Record<string, readonly string[]> | undefined;
    let privateColumns: Record<string, readonly string[]> | undefined;
    let totalTableColumns = 0;
    let retainedColumnCount = 0;
    let prunedColumnCount = 0;
    let estimatedWireSavingsRatio = 0;

    if (view.kind === "view") {
      const prunedIncSet = new Set(prunedIncludes ?? []);
      const serverTables = uniqueSorted([
        ...(rootTable ? [rootTable] : []),
        ...(view.metadata.tables ?? []).filter((t) => tablesByName.get(t)?.kind === "table"),
        ...(view.metadata.includes ?? [])
          .filter((inc) => !prunedIncSet.has(inc.field) && inc.targetTable)
          .map((inc) => inc.targetTable!),
      ]);

      const privMap: Record<string, readonly string[]> = {};
      for (const tName of serverTables) {
        totalTableColumns += getTableColumns(tablesByName.get(tName)).length;
        const privCols = uniqueSorted(getTablePrivateColumns(tablesByName.get(tName)));
        if (privCols.length > 0) privMap[tName] = privCols;
      }
      if (Object.keys(privMap).length > 0) privateColumns = privMap;

      const canPrune =
        enableProjectionPruning &&
        !st.widened &&
        (st.hasExplicitConsumerDemand ||
          (view.metadata.selectedFields && view.metadata.selectedFields.length > 0));

      if (canPrune && serverTables.length > 0) {
        const proj: Record<string, readonly string[]> = {};
        const sqlProj: Record<string, readonly string[]> = {};
        const prunedMap: Record<string, readonly string[]> = {};
        let totalWeight = 0;
        let prunedWeight = 0;

        for (const tName of serverTables) {
          const tblNode = tablesByName.get(tName);
          const allCols = getTableColumns(tblNode);
          const allColSet = new Set(allCols);
          const privSet = getTablePrivateColumns(tblNode);
          const sqlRetained = new Set<string>(mandatoryMap.get(tName) ?? []);

          // Table-specific explicit demands
          for (const col of st.tableColumns.get(tName) ?? []) {
            if (allColSet.size === 0 || allColSet.has(col)) sqlRetained.add(col);
          }

          // Include child table demands
          for (const inc of view.metadata.includes ?? []) {
            if (inc.targetTable === tName && !prunedIncSet.has(inc.field)) {
              const incDemand = st.includes.get(inc.field);
              if (incDemand && incDemand.columns !== "*" && incDemand.columns !== "count-only") {
                for (const c of incDemand.columns) sqlRetained.add(c);
              } else if (inc.projectedFields) {
                for (const c of inc.projectedFields) sqlRetained.add(c);
              }
            }
          }

          // View-level column demands (map to rootTable or any table containing the column)
          if (st.hasExplicitConsumerDemand) {
            for (const col of st.columns) {
              if (allColSet.size > 0) {
                if (allColSet.has(col)) sqlRetained.add(col);
              } else if (tName === rootTable) {
                sqlRetained.add(col);
              }
            }
          } else if (view.metadata.selectedFields && view.metadata.selectedFields.length > 0) {
            for (const col of view.metadata.selectedFields) {
              if (allColSet.size > 0) {
                if (allColSet.has(col)) sqlRetained.add(col);
              } else if (tName === rootTable) {
                sqlRetained.add(col);
              }
            }
          }

          // Wire projections NEVER include private columns (even when scopeFields/authorizeFields reference them),
          // while SQL projections keep scopeFields/authorizeFields so server-side checks can evaluate them!
          const wireRetained = new Set<string>([...sqlRetained].filter((c) => !privSet.has(c)));
          const sortedWireRetained = uniqueSorted(wireRetained);
          const sortedSqlRetained = uniqueSorted(sqlRetained);
          proj[tName] = sortedWireRetained;
          sqlProj[tName] = sortedSqlRetained;
          retainedColumnCount += sortedWireRetained.length;

          if (allCols.length > 0) {
            const prunedForTable = uniqueSorted(allCols.filter((c) => !wireRetained.has(c)));
            if (prunedForTable.length > 0) {
              prunedMap[tName] = prunedForTable;
              prunedColumnCount += prunedForTable.length;
            }
            for (const c of allCols) {
              const w = columnWeight(c);
              totalWeight += w;
              if (!wireRetained.has(c)) prunedWeight += w;
            }
          }
        }

        if (Object.keys(proj).length > 0) {
          wireProjection = "minimal";
          projectedColumns = proj;
          sqlProjectedColumns = sqlProj;
          if (Object.keys(prunedMap).length > 0) prunedColumns = prunedMap;
          estimatedWireSavingsRatio =
            totalWeight > 0 ? Number((prunedWeight / totalWeight).toFixed(3)) : 0;
        }
      } else {
        retainedColumnCount = totalTableColumns;
      }
    }

    mutablePlans.set(view.name, {
      node: view,
      rootTable,
      wireProjection,
      projectedColumns,
      sqlProjectedColumns,
      mandatoryColumns: mandatoryRecord,
      sqlMandatoryColumns: sqlMandatoryRecord,
      prunedColumns,
      privateColumns,
      prunedIncludes,
      relCountRewrites: viewRelCounts,
      widenedToStar: st.widened,
      wideningCulprits: [...st.culprits],
      demands: [...st.demands],
      totalTableColumns,
      retainedColumnCount,
      prunedColumnCount,
      estimatedWireSavingsRatio,
    });
  }

  // --------------------------------------------------------------------------
  // PASS 4 (run before Pass 3 metadata finalization): Safe Predicate Pushdown
  // --------------------------------------------------------------------------
  const pushdownRewrites: PushdownRewrite[] = [];
  // Count direct consumers of each base view to know whether pushing into parent is isolated
  const derivedByParent = new Map<string, ApplicationNode[]>();
  for (const n of viewsByName.values()) {
    if (n.kind === "derivedView" && typeof n.metadata.from === "string") {
      const list = derivedByParent.get(n.metadata.from) ?? [];
      list.push(n);
      derivedByParent.set(n.metadata.from, list);
    }
  }

  if (enablePredicatePushdown) {
    for (const node of [...viewsByName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (node.kind !== "derivedView" || !node.metadata.filter) continue;
      const parentName = typeof node.metadata.from === "string" ? node.metadata.from : undefined;
      if (!parentName) continue;
      const parentNode = viewsByName.get(parentName);

      const metaAny = node.metadata as Record<string, unknown>;
      const filterSource = typeof metaAny.filterSource === "string" ? metaAny.filterSource : undefined;
      const localStateNames = new Set<string>(node.metadata.state ?? []);
      const allowedParams = new Set<string>(Object.keys(parentNode?.metadata.params ?? {}));

      if (!filterSource) {
        pushdownRewrites.push({
          derivedViewName: node.name,
          parentViewName: parentName,
          status: "kept-client",
          reason:
            localStateNames.size > 0
              ? `Depends on local interactive state [${uniqueSorted(localStateNames).join(", ")}]; keeping client-side avoids server round-trips.`
              : "Filter source expression unavailable for static IR pushdown; keeping client-side.",
          referencedColumns: [],
          referencedLocalState: uniqueSorted(localStateNames),
          referencedParams: [],
        });
        continue;
      }

      const parsedCb = parseFilterCallbackSource(filterSource);
      if (!parsedCb) {
        pushdownRewrites.push({
          derivedViewName: node.name,
          parentViewName: parentName,
          status: "kept-client",
          reason: "Filter callback uses multi-statement block logic; keeping client-side for semantic preservation.",
          sourceExpression: filterSource,
          referencedColumns: [],
          referencedLocalState: uniqueSorted(localStateNames),
          referencedParams: [],
        });
        continue;
      }

      // Detect references to ctx / destructured local state or `with` views
      const referencedLocalState = new Set<string>();
      const aliasToCanonicalState = new Map<string, string>();
      for (const stName of localStateNames) aliasToCanonicalState.set(stName, stName);
      for (const wName of node.metadata.with ?? []) aliasToCanonicalState.set(wName, wName);
      for (const [alias, propName] of parsedCb.ctxDestructured) {
        aliasToCanonicalState.set(alias, propName);
      }
      if (parsedCb.ctxParam) aliasToCanonicalState.set(parsedCb.ctxParam, parsedCb.ctxParam);

      for (const [alias, canonical] of aliasToCanonicalState) {
        if (alias === parsedCb.rowParam) continue;
        if (new RegExp(`\\b${alias}\\b`).test(parsedCb.body)) {
          referencedLocalState.add(canonical);
        }
      }

      if (referencedLocalState.size > 0) {
        pushdownRewrites.push({
          derivedViewName: node.name,
          parentViewName: parentName,
          status: "kept-client",
          reason: `Depends on interactive local state [${uniqueSorted(referencedLocalState).join(", ")}]; keeping client-side preserves 0 round-trip interactivity.`,
          sourceExpression: filterSource,
          referencedColumns: extractColumnRefsFromExpr(parsedCb.body)
            .filter((r) => r.alias === parsedCb.rowParam)
            .map((r) => r.column),
          referencedLocalState: uniqueSorted(referencedLocalState),
          referencedParams: [],
        });
        continue;
      }

      const parseCtx: PredicateParseCtx = {
        rowParam: parsedCb.rowParam,
        allowedParams,
        localStateNames,
        referencedColumns: new Set(),
        referencedParams: new Set(),
        referencedLocalState: new Set(),
      };
      const ir = parseIrPredicate(parsedCb.body, parseCtx);
      if (!ir) {
        pushdownRewrites.push({
          derivedViewName: node.name,
          parentViewName: parentName,
          status: "kept-client",
          reason: "Filter expression contains non-IR JS logic (e.g. string methods or arbitrary closure); keeping client-side for semantic preservation.",
          sourceExpression: filterSource,
          referencedColumns: uniqueSorted(
            extractColumnRefsFromExpr(parsedCb.body)
              .filter((r) => r.alias === parsedCb.rowParam)
              .map((r) => r.column),
          ),
          referencedLocalState: [],
          referencedParams: [],
        });
        continue;
      }

      const predicates = ir.op === "and" ? [...ir.args] : [ir];
      const rewrite: PushdownRewrite = {
        derivedViewName: node.name,
        parentViewName: parentName,
        status: "pushed",
        reason: `Pure IR-representable predicate over row fields [${uniqueSorted(parseCtx.referencedColumns).join(", ")}] safely pushed left of the cut line.`,
        sourceExpression: filterSource,
        predicates,
        referencedColumns: uniqueSorted(parseCtx.referencedColumns),
        referencedLocalState: [],
        referencedParams: uniqueSorted(parseCtx.referencedParams),
      };
      pushdownRewrites.push(rewrite);

      const derivedPlan = mutablePlans.get(node.name);
      if (derivedPlan) {
        derivedPlan.pushdownPredicates = predicates;
      }
      // Also attach pushdown predicates to parent view ONLY if this derivedView is its sole consumer
      const parentConsumers = graph.edges.filter(
        (e) =>
          parentNode &&
          e.to === parentNode.id &&
          (e.kind === "reads" || e.kind === "route-owns"),
      );
      const nonDerivedConsumers = parentConsumers.filter((e) => {
        const src = nodesById.get(e.from);
        return src && src.id !== node.id && src.kind !== "route";
      });
      const siblingDerived = (derivedByParent.get(parentName) ?? []).filter((d) => d.id !== node.id);
      if (nonDerivedConsumers.length === 0 && siblingDerived.length === 0) {
        const parentPlan = mutablePlans.get(parentName);
        if (parentPlan) {
          parentPlan.pushdownPredicates = [
            ...(parentPlan.pushdownPredicates ?? []),
            ...predicates,
          ];
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // PASS 3: Cross-View Cut Merging & Subsumption (MQO)
  // --------------------------------------------------------------------------
  const mergedCuts: MergedCutPlan[] = [];

  if (enableCutMerging) {
    // Resolve a view or derivedView name to its underlying base server view
    const resolveBaseServerView = (vName: string): string | undefined => {
      const seen = new Set<string>();
      let cur = viewsByName.get(vName);
      while (cur && !seen.has(cur.name)) {
        seen.add(cur.name);
        if (cur.kind === "view") {
          return cur.placement === "client" ? undefined : cur.name;
        }
        if (typeof cur.metadata.from === "string") {
          cur = viewsByName.get(cur.metadata.from);
        } else {
          break;
        }
      }
      return undefined;
    };

    const globalViews = routers.flatMap((rt) => rt.metadata.globalViews ?? []);

    // Build co-mounted groups: routeId -> set of base server view names
    const coMountedGroups: Array<{ readonly groupId: string; readonly views: string[] }> = [];
    for (const route of [...routesByName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const chain: ApplicationNode[] = [];
      const seen = new Set<string>();
      let cur: ApplicationNode | undefined = route;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        chain.unshift(cur);
        cur = cur.metadata.parentRouteId ? routesByName.get(cur.metadata.parentRouteId) : undefined;
      }
      const rawViews = new Set<string>([...globalViews]);
      for (const r of chain) {
        for (const v of r.metadata.views ?? []) rawViews.add(v);
        if (r.metadata.surface) {
          const s = surfacesByName.get(r.metadata.surface);
          for (const v of s?.metadata.views ?? []) rawViews.add(v);
        }
      }
      const baseViews = uniqueSorted(
        [...rawViews].map(resolveBaseServerView).filter((v): v is string => Boolean(v)),
      );
      if (baseViews.length >= 2) {
        coMountedGroups.push({ groupId: route.name, views: baseViews });
      }
    }

    // Also include surfaces that co-mount >= 2 base views directly (even without routes)
    for (const surface of [...surfacesByName.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const baseViews = uniqueSorted(
        (surface.metadata.views ?? [])
          .map(resolveBaseServerView)
          .filter((v): v is string => Boolean(v)),
      );
      if (baseViews.length >= 2) {
        coMountedGroups.push({ groupId: `surface:${surface.name}`, views: baseViews });
      }
    }

    // Map co-mounted view pairs -> routeIds
    const pairRoutes = new Map<string, Set<string>>();
    for (const group of coMountedGroups) {
      for (let i = 0; i < group.views.length; i++) {
        for (let j = i + 1; j < group.views.length; j++) {
          const key = `${group.views[i]!}\u0000${group.views[j]!}`;
          let set = pairRoutes.get(key);
          if (!set) pairRoutes.set(key, (set = new Set()));
          set.add(group.groupId);
        }
      }
    }

    const viewScopeKey = (v: ApplicationNode): string => {
      const vMeta = v.metadata as Record<string, unknown>;
      if (typeof vMeta.scopeKey === "string") return vMeta.scopeKey;
      const rootT = findRootServerTable(v, tablesByName);
      const tMeta = rootT ? (tablesByName.get(rootT)?.metadata as Record<string, unknown> | undefined) : undefined;
      if (tMeta && typeof tMeta.scopeKey === "string") return tMeta.scopeKey;
      if (tMeta?.hasScope === true) return `scoped:${rootT}`;
      return "public";
    };

    const hasJoins = (v: ApplicationNode) =>
      Boolean(v.metadata.joinDescriptors?.length || v.metadata.joins?.length);

    const normalizedWhereSet = (v: ApplicationNode): string[] =>
      uniqueSorted(
        (v.metadata.where ?? []).flatMap((w) =>
          splitTopLevelConjuncts(normalizeExprAliases(w, hasJoins(v))),
        ),
      );

    const normalizedOrderBy = (v: ApplicationNode): string[] =>
      (v.metadata.orderBy ?? []).map((o) => normalizeExprAliases(o, hasJoins(v)));

    const getViewLimitState = (
      v: ApplicationNode,
    ):
      | { readonly kind: "none" }
      | { readonly kind: "static"; readonly value: number }
      | { readonly kind: "dynamic"; readonly expr?: string } => {
      if (
        v.metadata.limitKind === "dynamic" ||
        v.metadata.hasDynamicLimit === true ||
        (v.metadata.limit as unknown) === "dynamic"
      ) {
        return { kind: "dynamic", expr: v.metadata.dynamicLimitExpr };
      }
      if (typeof v.metadata.limit === "number") {
        return { kind: "static", value: v.metadata.limit };
      }
      return { kind: "none" };
    };

    const normalizedJoinDescriptors = (v: ApplicationNode): unknown[] => {
      const descs = v.metadata.joinDescriptors as readonly JoinMetadata[] | undefined;
      if (descs && descs.length > 0) {
        return descs.map((j) => ({
          kind: j.kind,
          table: j.table,
          alias: j.alias,
          on: j.on ? normalizeExprAliases(j.on, true) : null,
        }));
      }
      return (v.metadata.joins ?? []).map((j) => {
        const parts = j.split(":");
        if (parts.length >= 4) {
          const kind = parts[0]!;
          const table = parts[1]!;
          const alias = parts[2]!;
          const onRaw = parts.slice(3).join(":");
          return {
            kind,
            table,
            alias,
            on: onRaw ? normalizeExprAliases(onRaw, true) : null,
          };
        }
        return j;
      });
    };

    const normalizedIncludes = (v: ApplicationNode): unknown[] =>
      [...(v.metadata.includes ?? [])]
        .map((inc) => ({
          field: inc.field,
          fragment: inc.fragment ?? null,
          targetTable: inc.targetTable ?? null,
          on: inc.on ? normalizeExprAliases(inc.on, true) : null,
          orderBy: inc.orderBy ? normalizeExprAliases(inc.orderBy, true) : null,
          limit: inc.limit ?? null,
          limitKind:
            inc.limitKind ??
            (inc.hasDynamicLimit ? "dynamic" : inc.limit !== undefined ? "static" : "none"),
          dynamicLimitExpr: inc.dynamicLimitExpr ?? null,
          projectedFields: inc.projectedFields ? uniqueSorted(inc.projectedFields) : null,
        }))
        .sort((x, y) => (x.field < y.field ? -1 : x.field > y.field ? 1 : 0));

    // Check if view A can physically subsume view B
    const checkSubsumption = (
      a: ApplicationNode,
      b: ApplicationNode,
    ): {
      readonly ok: boolean;
      readonly extraWhere?: readonly string[];
      readonly filterPredicate?: PushdownPredicateIr;
      readonly referencedColumns?: readonly string[];
    } => {
      const rootA = findRootServerTable(a, tablesByName);
      const rootB = findRootServerTable(b, tablesByName);
      if (!rootA || rootA !== rootB) return { ok: false };

      // Never merge views with distinct RLS scopeKey requirements
      if (viewScopeKey(a) !== viewScopeKey(b)) return { ok: false };

      // Never merge views with incompatible groupBy / aggregates
      if (
        canonicalJson(a.metadata.groupBy ?? []) !== canonicalJson(b.metadata.groupBy ?? []) ||
        canonicalJson(a.metadata.aggregates ?? []) !== canonicalJson(b.metadata.aggregates ?? [])
      ) {
        return { ok: false };
      }

      // P1-45: Compare canonical join descriptors (including alias bindings and ON conditions)
      if (
        canonicalJson(normalizedJoinDescriptors(a)) !==
        canonicalJson(normalizedJoinDescriptors(b))
      ) {
        return { ok: false };
      }

      // P1-46: Compare includes so views requiring relation includes never merge into views omitting/altering them
      if (canonicalJson(normalizedIncludes(a)) !== canonicalJson(normalizedIncludes(b))) {
        return { ok: false };
      }

      // Compatible params
      if (canonicalJson(a.metadata.params ?? {}) !== canonicalJson(b.metadata.params ?? {})) {
        return { ok: false };
      }

      // Closed projection compatibility: physical view A with explicit `.select(...)` must cover B's projection with identical column mappings
      const aSelected = a.metadata.selectedFields;
      const bSelected = b.metadata.selectedFields;
      if (aSelected && aSelected.length > 0) {
        if (!bSelected || bSelected.length === 0) return { ok: false };
        const aSelectedSet = new Set(aSelected);
        for (const f of bSelected) {
          if (!aSelectedSet.has(f)) return { ok: false };
          const aExpr = a.metadata.selectExpressions?.[f];
          const bExpr = b.metadata.selectExpressions?.[f];
          if (aExpr !== undefined && bExpr !== undefined && aExpr !== bExpr) {
            return { ok: false };
          }
        }
      } else if (
        b.metadata.selectExpressions &&
        Object.entries(b.metadata.selectExpressions).some(
          ([k, expr]) => expr !== `${rootA}.${k}` && expr !== `$.${k}`,
        )
      ) {
        // B remaps/computes output aliases that A's default flat projection cannot satisfy via simple column slicing
        return { ok: false };
      }

      // P1-42: Disable subsumption/merging whenever either view has a dynamic/unknown limit
      const limStateA = getViewLimitState(a);
      const limStateB = getViewLimitState(b);
      if (limStateA.kind === "dynamic" || limStateB.kind === "dynamic") {
        return { ok: false };
      }
      const limA = limStateA.kind === "static" ? limStateA.value : undefined;
      const limB = limStateB.kind === "static" ? limStateB.value : undefined;

      // P1-43: OrderBy compatibility — require equivalent effective ordering whenever bounded by a limit
      const ordA = normalizedOrderBy(a);
      const ordB = normalizedOrderBy(b);
      const sameOrder = canonicalJson(ordA) === canonicalJson(ordB);
      const hasAnyLimit = limA !== undefined || limB !== undefined;
      if (hasAnyLimit) {
        if (!sameOrder) return { ok: false };
      } else if (!sameOrder && ordB.length > 0) {
        // Client refinement does not re-sort; never drop or alter B's explicit ordering
        return { ok: false };
      }

      // Where predicate subsumption: every conjunct in A must appear in B
      const whereA = normalizedWhereSet(a);
      const whereB = normalizedWhereSet(b);
      const whereBSet = new Set(whereB);
      const aSubsumesWhere = whereA.every((c) => whereBSet.has(c));
      if (!aSubsumesWhere) return { ok: false };

      const extraWhere = whereB.filter((c) => !whereA.includes(c));

      // Limit compatibility
      if (extraWhere.length > 0) {
        // Stricter where on B requires A to have NO limit so A doesn't truncate B's matching rows!
        if (limA !== undefined) return { ok: false };
      } else {
        // Identical where:
        if (limA !== undefined && limB !== undefined && limA !== limB) {
          // Only merge different limits if orders are identical (physical uses max limit)
          if (!sameOrder) return { ok: false };
          if (limA < limB) return { ok: false }; // Let B subsume A instead!
        } else if (limA !== undefined && limB === undefined) {
          // Limited A cannot subsume unlimited B!
          return { ok: false };
        }
      }

      // P1-48: Verify EVERY residual refinement predicate is provably client-executable over physical view A's available columns
      let filterPredicate: PushdownPredicateIr | undefined;
      let referencedColumns: readonly string[] | undefined;
      if (extraWhere.length > 0) {
        // Joined views without an explicit flat projection do not expose flat `row[col]` properties client-side
        if (
          (a.metadata.joins?.length ?? 0) > 0 &&
          !(a.metadata.selectedFields && a.metadata.selectedFields.length > 0)
        ) {
          return { ok: false };
        }

        const declaredParams = new Set(Object.keys(a.metadata.params ?? {}));
        const parseCtx: PredicateParseCtx = {
          rowParam: "$",
          allowedParams: declaredParams,
          localStateNames: new Set(),
          referencedColumns: new Set(),
          referencedParams: new Set(),
          referencedLocalState: new Set(),
        };
        const parsedArgs: PushdownPredicateIr[] = [];
        for (const w of extraWhere) {
          const pred = parseIrPredicate(w, parseCtx);
          if (!pred) return { ok: false };
          parsedArgs.push(pred);
        }
        if (parsedArgs.length !== extraWhere.length) {
          return { ok: false };
        }
        // Every referenced param must be explicitly declared on A
        for (const refParam of parseCtx.referencedParams) {
          if (!declaredParams.has(refParam)) return { ok: false };
        }

        // Verify every referenced column is visible (non-private), valid on rootA, and available on physical view A
        const rootTblNode = tablesByName.get(rootA);
        const rootPrivSet = getTablePrivateColumns(rootTblNode);
        const rootKnownCols = new Set(getTableColumns(rootTblNode));
        const aSelectedSet =
          a.metadata.selectedFields && a.metadata.selectedFields.length > 0
            ? new Set(a.metadata.selectedFields)
            : undefined;
        const aSelectExprs = a.metadata.selectExpressions;

        for (const col of parseCtx.referencedColumns) {
          if (rootPrivSet.has(col)) return { ok: false };
          if (rootKnownCols.size > 0 && !rootKnownCols.has(col)) return { ok: false };
          if (aSelectedSet) {
            if (!aSelectedSet.has(col)) return { ok: false };
            if (aSelectExprs && col in aSelectExprs) {
              const mapped = aSelectExprs[col]!;
              if (mapped !== `${rootA}.${col}` && mapped !== `$.${col}`) {
                return { ok: false };
              }
            }
          }
        }

        filterPredicate =
          parsedArgs.length === 1 ? parsedArgs[0]! : { op: "and", args: parsedArgs };
        referencedColumns = uniqueSorted(parseCtx.referencedColumns);
      }

      return {
        ok: true,
        extraWhere: extraWhere.length > 0 ? extraWhere : undefined,
        filterPredicate,
        referencedColumns,
      };
    };

    // Greedily build merged physical cuts
    const alreadySubsumed = new Set<string>();
    const physicalClusters = new Map<
      string,
      {
        readonly physicalCutName: string;
        readonly rootTable: string;
        readonly routeIds: Set<string>;
        readonly subsumed: Map<
          string,
          {
            readonly extraWhere?: readonly string[];
            readonly filterPredicate?: PushdownPredicateIr;
            readonly referencedColumns?: readonly string[];
          }
        >;
      }
    >();

    for (const [pairKey, routeSet] of [...pairRoutes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const [name1, name2] = pairKey.split("\u0000") as [string, string];
      const v1 = viewsByName.get(name1);
      const v2 = viewsByName.get(name2);
      if (!v1 || !v2) continue;
      if (alreadySubsumed.has(name1) && alreadySubsumed.has(name2)) continue;

      const s12 = checkSubsumption(v1, v2);
      const s21 = checkSubsumption(v2, v1);

      let physical: ApplicationNode | undefined;
      let subsumed: ApplicationNode | undefined;
      let subInfo:
        | {
            readonly extraWhere?: readonly string[];
            readonly filterPredicate?: PushdownPredicateIr;
            readonly referencedColumns?: readonly string[];
          }
        | undefined;

      if (s12.ok && !s21.ok) {
        physical = v1;
        subsumed = v2;
        subInfo = s12;
      } else if (s21.ok && !s12.ok) {
        physical = v2;
        subsumed = v1;
        subInfo = s21;
      } else if (s12.ok && s21.ok) {
        // Mutual subsumption: prefer already-active physical cluster, else wider projection, else alphabetical
        if (physicalClusters.has(v2.name) && !physicalClusters.has(v1.name)) {
          physical = v2;
          subsumed = v1;
          subInfo = s21;
        } else if (physicalClusters.has(v1.name) && !physicalClusters.has(v2.name)) {
          physical = v1;
          subsumed = v2;
          subInfo = s12;
        } else {
          const p1Cols = mutablePlans.get(v1.name)?.retainedColumnCount ?? 0;
          const p2Cols = mutablePlans.get(v2.name)?.retainedColumnCount ?? 0;
          if (p2Cols > p1Cols) {
            physical = v2;
            subsumed = v1;
            subInfo = s21;
          } else {
            physical = v1;
            subsumed = v2;
            subInfo = s12;
          }
        }
      }

      if (!physical || !subsumed || !subInfo) continue;
      // Avoid chaining A -> B -> C; fold into existing root physical cut if needed
      if (alreadySubsumed.has(physical.name) || alreadySubsumed.has(subsumed.name)) continue;

      const rootTable = findRootServerTable(physical, tablesByName)!;
      let cluster = physicalClusters.get(physical.name);
      if (!cluster) {
        cluster = {
          physicalCutName: physical.name,
          rootTable,
          routeIds: new Set(),
          subsumed: new Map(),
        };
        physicalClusters.set(physical.name, cluster);
      }
      for (const rId of routeSet) cluster.routeIds.add(rId);
      cluster.subsumed.set(subsumed.name, subInfo);
      alreadySubsumed.add(subsumed.name);
    }

    // Finalize merged cut plans and widen physical cut's unionProjectedColumns
    for (const cluster of [...physicalClusters.values()].sort((a, b) =>
      a.physicalCutName < b.physicalCutName ? -1 : 1,
    )) {
      const logicalViews = [cluster.physicalCutName, ...[...cluster.subsumed.keys()].sort()];
      const subsumedViews = [...cluster.subsumed.keys()].sort();
      const physPlan = mutablePlans.get(cluster.physicalCutName)!;

      let unionIsStar = physPlan.wireProjection === "full";
      const unionColsByTable = new Map<string, Set<string>>();
      const unionSqlColsByTable = new Map<string, Set<string>>();
      const addWireCols = (map: Readonly<Record<string, readonly string[]>> | undefined) => {
        if (!map) return;
        for (const [tName, cols] of Object.entries(map)) {
          const privSet = getTablePrivateColumns(tablesByName.get(tName));
          let set = unionColsByTable.get(tName);
          if (!set) unionColsByTable.set(tName, (set = new Set()));
          for (const c of cols) {
            if (!privSet.has(c)) set.add(c);
          }
        }
      };
      const addSqlCols = (map: Readonly<Record<string, readonly string[]>> | undefined) => {
        if (!map) return;
        for (const [tName, cols] of Object.entries(map)) {
          let set = unionSqlColsByTable.get(tName);
          if (!set) unionSqlColsByTable.set(tName, (set = new Set()));
          for (const c of cols) set.add(c);
        }
      };

      addWireCols(physPlan.projectedColumns);
      addWireCols(physPlan.mandatoryColumns);
      addSqlCols(physPlan.sqlProjectedColumns ?? physPlan.projectedColumns);
      addSqlCols(physPlan.sqlMandatoryColumns);

      let maxLimit: number | undefined = physPlan.node.metadata.limit;
      const clientRefinements: Record<string, MergedCutClientRefinement> = {};
      const rootPrivSet = getTablePrivateColumns(tablesByName.get(cluster.rootTable));

      for (const subName of subsumedViews) {
        const subPlan = mutablePlans.get(subName)!;
        const subInfo = cluster.subsumed.get(subName)!;
        if (subPlan.wireProjection === "full") unionIsStar = true;
        addWireCols(subPlan.projectedColumns);
        addWireCols(subPlan.mandatoryColumns);
        addSqlCols(subPlan.sqlProjectedColumns ?? subPlan.projectedColumns);
        addSqlCols(subPlan.sqlMandatoryColumns);

        // Ensure verified extraWhere columns are present on the physical cut (never adding private cols to wire!)
        if (subInfo.referencedColumns && subInfo.referencedColumns.length > 0) {
          for (const col of subInfo.referencedColumns) {
            let sqlSet = unionSqlColsByTable.get(cluster.rootTable);
            if (!sqlSet) unionSqlColsByTable.set(cluster.rootTable, (sqlSet = new Set()));
            sqlSet.add(col);
            if (!rootPrivSet.has(col)) {
              let set = unionColsByTable.get(cluster.rootTable);
              if (!set) unionColsByTable.set(cluster.rootTable, (set = new Set()));
              set.add(col);
            }
          }
        }

        const subLim = subPlan.node.metadata.limit;
        if (maxLimit !== undefined && subLim !== undefined) {
          maxLimit = Math.max(maxLimit, subLim);
        } else if (subLim === undefined) {
          maxLimit = undefined;
        }

        subPlan.mergedInto = cluster.physicalCutName;

        const rootSubCols = subPlan.projectedColumns?.[cluster.rootTable];
        clientRefinements[subName] = {
          columns:
            subPlan.wireProjection === "minimal" && rootSubCols
              ? rootSubCols.filter((c) => !rootPrivSet.has(c))
              : "*",
          ...(subInfo.extraWhere ? { extraWhere: subInfo.extraWhere } : {}),
          ...(subInfo.filterPredicate ? { filterPredicate: subInfo.filterPredicate } : {}),
          ...(subLim !== undefined ? { limit: subLim } : {}),
        };
      }

      let unionProjectedColumns: Readonly<Record<string, readonly string[]>> | "*" = "*";
      if (!unionIsStar && unionColsByTable.size > 0) {
        const rec: Record<string, readonly string[]> = {};
        for (const [tName, cols] of [...unionColsByTable.entries()].sort(([a], [b]) =>
          a < b ? -1 : 1,
        )) {
          rec[tName] = uniqueSorted(cols);
        }
        const sqlRec: Record<string, readonly string[]> = {};
        for (const [tName, cols] of [...unionSqlColsByTable.entries()].sort(([a], [b]) =>
          a < b ? -1 : 1,
        )) {
          sqlRec[tName] = uniqueSorted(cols);
        }
        unionProjectedColumns = rec;
        physPlan.projectedColumns = rec;
        physPlan.sqlProjectedColumns = sqlRec;
        physPlan.wireProjection = "minimal";
      } else {
        physPlan.wireProjection = "full";
        physPlan.projectedColumns = undefined;
        physPlan.sqlProjectedColumns = undefined;
      }

      mergedCuts.push({
        physicalCutName: cluster.physicalCutName,
        rootTable: cluster.rootTable,
        routeIds: uniqueSorted(cluster.routeIds),
        logicalViews,
        subsumedViews,
        unionProjectedColumns,
        ...(maxLimit !== undefined ? { maxLimit } : {}),
        clientRefinements,
        savedSubscriptions: subsumedViews.length,
      });
    }
  }

  // --------------------------------------------------------------------------
  // PASS 5: Profile-Guided Optimization (PGO) from TraceEvent v1 / TraceProfileReport
  // --------------------------------------------------------------------------
  const pgoRecommendations: PgoRecommendation[] = [];
  const normalizedTrace = enablePgo ? normalizeTraceInput(options.trace) : undefined;

  if (normalizedTrace) {
    const { report: traceReport, rawEvents } = normalizedTrace;

    // Group raw events by normalized view name
    const eventsByView = new Map<string, TraceEventLike[]>();
    for (const ev of rawEvents) {
      if (!ev || typeof ev !== "object" || !ev.definitionId) continue;
      const vName = stripDefinitionPrefix(ev.definitionId);
      const list = eventsByView.get(vName) ?? [];
      list.push(ev);
      eventsByView.set(vName, list);
    }

    const READ_KINDS = new Set(["render", "read", "dom", "derive", "consume"]);
    const BIND_KINDS = new Set(["bind", "subscribe", "prefetch", "mount"]);
    const LOAD_MORE_KINDS = new Set(["loadMore", "setLimit", "paginate"]);

    const processedViews = new Set<string>();
    const allTraceDefIds = uniqueSorted([
      ...Object.keys(traceReport.definitions),
      ...eventsByView.keys(),
    ]);

    for (const rawDefId of allTraceDefIds) {
      if (rawDefId === "(unknown)") continue;
      const viewName = stripDefinitionPrefix(rawDefId);
      if (processedViews.has(viewName)) continue;
      processedViews.add(viewName);

      const viewNode = viewsByName.get(viewName);
      const viewPlan = mutablePlans.get(viewName);
      const defStats =
        traceReport.definitions[rawDefId] ??
        traceReport.definitions[`view:${viewName}`] ??
        traceReport.definitions[viewName];
      const evs = eventsByView.get(viewName) ?? [];

      // 1. Detect unused mounted/prefetched cuts (UIVM302)
      let isUnused = false;
      let bindCount = defStats?.binds ?? 0;
      let disposeCount = defStats?.disposes ?? 0;
      let readCount = 0;
      let prefetchCount = 0;
      let loadMoreCount = 0;
      let deltaCount = 0;
      let deltaBytes = 0;
      const fieldTouchCounts = new Map<string, number>();

      if (evs.length > 0) {
        bindCount = 0;
        disposeCount = 0;
        for (const ev of evs) {
          if (BIND_KINDS.has(ev.kind)) bindCount++;
          if (ev.kind === "prefetch") prefetchCount++;
          if (ev.kind === "dispose" || ev.kind === "unsubscribe") disposeCount++;
          if (READ_KINDS.has(ev.kind)) readCount++;
          if (LOAD_MORE_KINDS.has(ev.kind)) loadMoreCount++;
          if (ev.kind === "delta" || ev.kind === "frame") {
            deltaCount++;
            deltaBytes += typeof ev.bytes === "number" ? ev.bytes : 0;
            if (Array.isArray(ev.fields)) {
              for (const f of ev.fields) {
                fieldTouchCounts.set(f, (fieldTouchCounts.get(f) ?? 0) + 1);
              }
            }
          }
        }
        // Check if any derivedView/consumer read from this view
        const hasDownstreamRead = [...viewsByName.values()].some((v) => {
          if (v.kind === "derivedView" && v.metadata.from === viewName) {
            const childEvs = eventsByView.get(v.name) ?? [];
            return childEvs.some((ce) => READ_KINDS.has(ce.kind));
          }
          return false;
        });
        if (bindCount > 0 && readCount === 0 && !hasDownstreamRead && (disposeCount > 0 || prefetchCount > 0)) {
          isUnused = true;
        }
      } else if (defStats) {
        if (defStats.binds > 0 && defStats.disposes >= defStats.binds && defStats.rowsOut === 0) {
          isUnused = true;
        }
      }

      if (isUnused) {
        const span = viewNode?.sourceSpan ?? { file: graph.entry, line: 1, column: 1 };
        const rec: PgoRecommendation = {
          kind: "unused-cut",
          viewName,
          message: `Cut "${viewName}" was mounted/prefetched ${bindCount} time(s) with 0 observed DOM/consumer reads before disposal.`,
          evidence: {
            view: viewName,
            binds: bindCount,
            disposes: disposeCount,
            prefetches: prefetchCount,
            reads: readCount,
            bytes: defStats?.bytes ?? deltaBytes,
          },
        };
        pgoRecommendations.push(rec);
        diagnostics.push({
          code: "UIVM302",
          severity: "warn",
          confidence: "inferred",
          message: rec.message,
          evidence: rec.evidence,
          sourceSpan: span,
          suggestedAction: `Remove "${viewName}" from eager route/preload lists or defer mounting until the UI surface actually renders it.`,
        });
      }

      // 2. Tune overscan / limit based on observed loadMore frequency & filter selectivity
      const declaredLimit = viewNode?.metadata.limit;
      if (loadMoreCount >= 2 && declaredLimit !== undefined) {
        const suggestedLimit = Math.min(declaredLimit * 2, declaredLimit + 50);
        const suggestedOverscan = Math.max(5, Math.ceil(declaredLimit * 0.25));
        if (viewPlan) {
          viewPlan.recommendedLimit = suggestedLimit;
          viewPlan.recommendedOverscan = suggestedOverscan;
        }
        pgoRecommendations.push({
          kind: "limit-tuning",
          viewName,
          message: `View "${viewName}" triggered ${loadMoreCount} loadMore expansions on limit(${declaredLimit}); recommend increasing limit to ${suggestedLimit} with overscan=${suggestedOverscan}.`,
          suggestedLimit,
          suggestedOverscan,
          evidence: { view: viewName, currentLimit: declaredLimit, loadMoreCount },
        });
      }

      const rowsIn = defStats?.rowsIn ?? 0;
      const rowsOut = defStats?.rowsOut ?? 0;
      if (rowsIn >= 20 && rowsOut > 0 && rowsOut / rowsIn < 0.4) {
        const selectivity = Number((rowsOut / rowsIn).toFixed(3));
        const targetParentName =
          viewNode?.kind === "derivedView" && typeof viewNode.metadata.from === "string"
            ? viewNode.metadata.from
            : viewName;
        const targetParentNode = viewsByName.get(targetParentName);
        const targetParentPlan = mutablePlans.get(targetParentName);
        const baseLimit = targetParentNode?.metadata.limit ?? 50;
        const suggestedOverscan = Math.min(100, Math.max(10, Math.ceil(baseLimit * (1 - selectivity))));
        if (targetParentPlan && targetParentPlan.recommendedOverscan === undefined) {
          targetParentPlan.recommendedOverscan = suggestedOverscan;
        }
        pgoRecommendations.push({
          kind: "overscan-tuning",
          viewName: targetParentName,
          message: `Low filter selectivity (${Math.round(selectivity * 100)}%, ${rowsOut}/${rowsIn} rows) observed for "${viewName}"; recommend overscan=${suggestedOverscan} on "${targetParentName}" or pushing static predicates server-side.`,
          suggestedOverscan,
          evidence: { view: viewName, targetView: targetParentName, rowsIn, rowsOut, selectivity },
        });
      }

      // 3. Flag high-churn wide-row columns
      const rootTable = viewPlan?.rootTable;
      const rootCols = rootTable ? getTableColumns(tablesByName.get(rootTable)) : [];
      const avgDeltaBytes = deltaCount > 0 ? deltaBytes / deltaCount : 0;
      if (deltaCount >= 5 && (avgDeltaBytes >= 512 || fieldTouchCounts.size > 0)) {
        const hotCols = [...fieldTouchCounts.entries()]
          .filter(([, count]) => count >= Math.max(3, Math.floor(deltaCount * 0.6)))
          .map(([col]) => col)
          .sort();
        if (hotCols.length > 0 && (rootCols.length >= 5 || avgDeltaBytes >= 512)) {
          pgoRecommendations.push({
            kind: "hot-column-split",
            viewName,
            message: `High-churn column(s) [${hotCols.join(", ")}] caused ${deltaCount} delta updates (avg ${Math.round(avgDeltaBytes)}B) on wide view "${viewName}"; consider splitting hot counters/fields into a lean side-cut or relCount.`,
            hotColumns: hotCols,
            evidence: {
              view: viewName,
              deltaCount,
              avgDeltaBytes: Math.round(avgDeltaBytes),
              hotColumns: hotCols,
              tableColumnCount: rootCols.length,
            },
          });
        }
      }
    }
  }

  // Sort diagnostics deterministically
  diagnostics.sort((a, b) => {
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.sourceSpan.file !== b.sourceSpan.file) return a.sourceSpan.file < b.sourceSpan.file ? -1 : 1;
    if (a.sourceSpan.line !== b.sourceSpan.line) return a.sourceSpan.line - b.sourceSpan.line;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });

  // --------------------------------------------------------------------------
  // Build OptimizedViewPlan map, OptimizationReport & CompiledPlanBundle
  // --------------------------------------------------------------------------
  const optimizedViews: Record<string, OptimizedViewPlan> = {};
  let minimalProjectionViews = 0;
  let widenedViews = 0;
  let totalPrunedColumns = 0;
  let totalPrunedIncludes = 0;
  let savingsNumerator = 0;
  let savingsDenominator = 0;

  for (const name of [...mutablePlans.keys()].sort()) {
    const mp = mutablePlans.get(name)!;
    const planFingerprint = shortHash({
      viewName: name,
      nodeFingerprint: mp.node.fingerprint,
      wireProjection: mp.wireProjection,
      projectedColumns: mp.projectedColumns,
      prunedIncludes: mp.prunedIncludes,
      mergedInto: mp.mergedInto,
      pushdownPredicates: mp.pushdownPredicates,
    });

    const optView: OptimizedViewPlan = {
      viewId: mp.node.id,
      viewName: name,
      kind: mp.node.kind as "view" | "derivedView" | "derivedValue",
      planFingerprint,
      ...(mp.rootTable ? { rootTable: mp.rootTable } : {}),
      wireProjection: mp.wireProjection,
      ...(mp.projectedColumns ? { projectedColumns: mp.projectedColumns } : {}),
      ...(mp.sqlProjectedColumns ? { sqlProjectedColumns: mp.sqlProjectedColumns } : {}),
      ...(Object.keys(mp.mandatoryColumns).length > 0 ? { mandatoryColumns: mp.mandatoryColumns } : {}),
      ...(mp.prunedColumns ? { prunedColumns: mp.prunedColumns } : {}),
      ...(mp.privateColumns ? { privateColumns: mp.privateColumns } : {}),
      ...(mp.prunedIncludes && mp.prunedIncludes.length > 0 ? { prunedIncludes: mp.prunedIncludes } : {}),
      ...(mp.relCountRewrites && mp.relCountRewrites.length > 0
        ? { relCountRewrites: mp.relCountRewrites }
        : {}),
      ...(mp.mergedInto ? { mergedInto: mp.mergedInto } : {}),
      ...(mp.pushdownPredicates && mp.pushdownPredicates.length > 0
        ? { pushdownPredicates: mp.pushdownPredicates }
        : {}),
      ...(mp.recommendedOverscan !== undefined ? { recommendedOverscan: mp.recommendedOverscan } : {}),
      ...(mp.recommendedLimit !== undefined ? { recommendedLimit: mp.recommendedLimit } : {}),
      widenedToStar: mp.widenedToStar,
      wideningCulprits: mp.wideningCulprits,
      demands: mp.demands,
      totalTableColumns: mp.totalTableColumns,
      retainedColumnCount: mp.retainedColumnCount,
      prunedColumnCount: mp.prunedColumnCount,
      estimatedWireSavingsRatio: mp.estimatedWireSavingsRatio,
    };

    optimizedViews[name] = optView;

    if (mp.node.kind === "view") {
      if (mp.wireProjection === "minimal") minimalProjectionViews++;
      if (mp.widenedToStar) widenedViews++;
      totalPrunedColumns += mp.prunedColumnCount;
      totalPrunedIncludes += mp.prunedIncludes?.length ?? 0;
      if (mp.totalTableColumns > 0) {
        savingsNumerator += mp.estimatedWireSavingsRatio * mp.totalTableColumns;
        savingsDenominator += mp.totalTableColumns;
      }
    }
  }

  const totalSavedSubscriptions = mergedCuts.reduce((acc, m) => acc + m.savedSubscriptions, 0);
  const totalPushedPredicates = pushdownRewrites.filter((p) => p.status === "pushed").length;
  const totalClientKeptPredicates = pushdownRewrites.filter((p) => p.status === "kept-client").length;

  const report: OptimizationReport = {
    protocolVersion: OPTIMIZER_PROTOCOL_VERSION,
    graphFingerprint: graph.fingerprint,
    totalViews: Object.keys(optimizedViews).length,
    minimalProjectionViews,
    widenedViews,
    totalPrunedColumns,
    totalPrunedIncludes,
    totalRelCountRewrites: relCountRewrites.length,
    totalMergedCuts: mergedCuts.length,
    totalSavedSubscriptions,
    totalPushedPredicates,
    totalClientKeptPredicates,
    estimatedWireSavingsRatio:
      savingsDenominator > 0 ? Number((savingsNumerator / savingsDenominator).toFixed(3)) : 0,
    views: optimizedViews,
    mergedCuts,
    relCountRewrites,
    pushdownRewrites,
    pgoRecommendations,
  };

  const bundle = buildCompiledPlanBundle(graph, report);

  const explainOptimizedView = (viewName: string): OptimizedViewExplanation => {
    const after = optimizedViews[viewName];
    const node = viewsByName.get(viewName);
    if (!after || !node) {
      const available = [...viewsByName.keys()].sort().join(", ") || "(none)";
      throw new Error(`Unknown view "${viewName}". Available views: ${available}`);
    }
    const mergedCut = mergedCuts.find(
      (m) => m.physicalCutName === viewName || m.subsumedViews.includes(viewName),
    );
    const viewRelCounts = relCountRewrites.filter((r) => r.viewName === viewName);
    const viewPushdowns = pushdownRewrites.filter(
      (p) => p.derivedViewName === viewName || p.parentViewName === viewName,
    );
    const viewPgo = pgoRecommendations.filter((p) => p.viewName === viewName);
    const viewDiags = diagnostics.filter(
      (d) => d.evidence.view === viewName || d.evidence.targetView === viewName,
    );

    const before = {
      wireProjection: (node.metadata.wireProjection === "minimal" ? "minimal" : "full") as
        | "full"
        | "minimal",
      selectedFields: [...(node.metadata.selectedFields ?? [])],
      includes: (node.metadata.includes ?? []).map((i) => i.field),
      placement: node.placement ?? "server",
      ...(node.metadata.limit !== undefined ? { limit: node.metadata.limit } : {}),
    };

    const parts: string[] = [];
    if (after.wireProjection === "minimal") {
      parts.push(
        `wireProjection=minimal (pruned ${after.prunedColumnCount} cols, ~${Math.round(after.estimatedWireSavingsRatio * 100)}% wire savings)`,
      );
    } else if (after.widenedToStar) {
      parts.push(`widened to '*' (${after.wideningCulprits[0]?.reason ?? "opaque consumer"})`);
    } else {
      parts.push(`wireProjection=full`);
    }
    if (after.mergedInto) {
      parts.push(`merged into physical cut "${after.mergedInto}" (0 extra server subscriptions)`);
    } else if (mergedCut) {
      parts.push(
        `physical cut serving [${mergedCut.logicalViews.join(", ")}] (saved ${mergedCut.savedSubscriptions} subscription(s))`,
      );
    }
    if (viewRelCounts.length > 0) {
      parts.push(
        `relCount rewrite: ${viewRelCounts.map((r) => `${r.includeField}->${r.synthesizedViewName}`).join(", ")}`,
      );
    }
    if (viewPushdowns.length > 0) {
      parts.push(
        `pushdown: ${viewPushdowns.map((p) => `${p.derivedViewName}=${p.status}`).join(", ")}`,
      );
    }

    return {
      protocolVersion: OPTIMIZER_PROTOCOL_VERSION,
      viewName,
      viewId: node.id,
      kind: after.kind,
      before,
      after,
      ...(mergedCut ? { mergedCut } : {}),
      relCountRewrites: viewRelCounts,
      pushdownRewrites: viewPushdowns,
      pgoRecommendations: viewPgo,
      diagnostics: viewDiags,
      summary: parts.join("; "),
    };
  };

  return {
    graph,
    bundle,
    report,
    diagnostics,
    explainOptimizedView,
  };
}

/**
 * Produces a deterministic, JSON-serializable, fingerprinted `CompiledPlanBundle`
 * ready for `virtual:uivm/plans` and runtime adoption by `createServer({ compiledPlans })`,
 * `createClient({ compiledPlans })`, and `selectColumnsForView(...)`.
 */
export function buildCompiledPlanBundle(
  graph: ApplicationGraph,
  report: OptimizationReport,
): CompiledPlanBundle {
  const views: Record<string, CompiledViewPlan> = {};
  const sqlProjections: Record<string, Readonly<Record<string, readonly string[]>>> = {};
  const privateColumns: Record<string, readonly string[]> = {};

  for (const node of [...graph.nodes].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (node.kind !== "table") continue;
    const priv = uniqueSorted(getTablePrivateColumns(node));
    if (priv.length > 0) privateColumns[node.name] = priv;
  }

  for (const viewName of Object.keys(report.views).sort()) {
    const v = report.views[viewName]!;
    const compiled: CompiledViewPlan = {
      viewName: v.viewName,
      planFingerprint: v.planFingerprint,
      ...(v.rootTable ? { rootTable: v.rootTable } : {}),
      wireProjection: v.wireProjection,
      ...(v.projectedColumns ? { projectedColumns: v.projectedColumns } : {}),
      ...(v.mandatoryColumns ? { mandatoryColumns: v.mandatoryColumns } : {}),
      ...(v.prunedColumns ? { prunedColumns: v.prunedColumns } : {}),
      ...(v.privateColumns ? { privateColumns: v.privateColumns } : {}),
      ...(v.prunedIncludes ? { prunedIncludes: v.prunedIncludes } : {}),
      ...(v.relCountRewrites ? { relCountRewrites: v.relCountRewrites } : {}),
      ...(v.mergedInto ? { mergedInto: v.mergedInto } : {}),
      ...(v.pushdownPredicates ? { pushdownPredicates: v.pushdownPredicates } : {}),
      ...(v.recommendedOverscan !== undefined ? { recommendedOverscan: v.recommendedOverscan } : {}),
      ...(v.recommendedLimit !== undefined ? { recommendedLimit: v.recommendedLimit } : {}),
    };
    views[viewName] = compiled;
    const sqlCols = v.sqlProjectedColumns ?? v.projectedColumns;
    if (v.wireProjection === "minimal" && sqlCols && Object.keys(sqlCols).length > 0) {
      sqlProjections[viewName] = sqlCols;
    }
  }

  // Build Route SSR plans
  const routes = graph.nodes.filter((n) => n.kind === "route").sort((a, b) => (a.name < b.name ? -1 : 1));
  const routeByName = new Map(routes.map((r) => [r.name, r]));
  const routers = graph.nodes.filter((n) => n.kind === "router");
  const globalViews = routers.flatMap((rt) => rt.metadata.globalViews ?? []);
  const routeSsrPlans: Record<string, RouteSsrPlan> = {};

  for (const route of routes) {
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

    const warmups = new Set(route.metadata.intentionalWarmups ?? []);
    const allOwned = uniqueSorted([
      ...globalViews,
      ...chain.flatMap((r) => r.metadata.views ?? []),
    ]);

    const criticalSet = new Set<string>();
    const deferredSet = new Set<string>();
    for (const vName of allOwned) {
      const physicalName = views[vName]?.mergedInto ?? vName;
      if (warmups.has(vName)) deferredSet.add(physicalName);
      else criticalSet.add(physicalName);
    }

    const routeMergedCuts = uniqueSorted(
      report.mergedCuts
        .filter((m) => m.routeIds.includes(route.name))
        .map((m) => m.physicalCutName),
    );

    routeSsrPlans[route.name] = {
      routeId: route.name,
      fullPath: fullPath || "/",
      criticalViews: uniqueSorted(criticalSet),
      deferredViews: uniqueSorted([...deferredSet].filter((v) => !criticalSet.has(v))),
      mergedCuts: routeMergedCuts,
    };
  }

  const payload = canonicalize({
    protocolVersion: OPTIMIZER_PROTOCOL_VERSION,
    graphFingerprint: graph.fingerprint,
    views,
    mergedCuts: report.mergedCuts,
    relCountRewrites: report.relCountRewrites,
    pushdownRewrites: report.pushdownRewrites,
    sqlProjections,
    ...(Object.keys(privateColumns).length > 0 ? { privateColumns } : {}),
    routeSsrPlans,
  }) as Omit<CompiledPlanBundle, "bundleFingerprint">;

  const bundleFingerprint = sha256Hex(canonicalJson(payload));

  return {
    ...payload,
    bundleFingerprint,
  };
}

/**
 * Strips all server-private columns and SQL projections from a `CompiledPlanBundle`
 * when emitting `virtual:uivm/plans` for `target: "client"`.
 */
export function stripClientCompiledPlanBundle(
  bundle: CompiledPlanBundle,
  graph: ApplicationGraph,
): CompiledPlanBundle {
  const privateByTable = new Map<string, Set<string>>();
  const readAllowByTable = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    if (node.kind !== "table") continue;
    const priv = new Set<string>(node.metadata.publish?.private ?? []);
    for (const f of node.metadata.fields ?? []) {
      if (f.private || f.publish === "private") priv.add(f.name);
    }
    if (priv.size > 0) privateByTable.set(node.name, priv);
    if (node.metadata.publish?.read && node.metadata.publish.read.length > 0) {
      readAllowByTable.set(node.name, new Set(node.metadata.publish.read));
    }
  }

  const isVisible = (tableName: string, col: string): boolean => {
    if (privateByTable.get(tableName)?.has(col)) return false;
    const allow = readAllowByTable.get(tableName);
    if (allow && !allow.has(col)) return false;
    return true;
  };

  const filterColMap = (
    map: Readonly<Record<string, readonly string[]>> | undefined,
  ): Readonly<Record<string, readonly string[]>> | undefined => {
    if (!map) return undefined;
    const out: Record<string, readonly string[]> = {};
    for (const [tName, cols] of Object.entries(map)) {
      out[tName] = cols.filter((c) => isVisible(tName, c));
    }
    return out;
  };

  const views: Record<string, CompiledViewPlan> = {};
  for (const [vName, vp] of Object.entries(bundle.views)) {
    views[vName] = {
      viewName: vp.viewName,
      planFingerprint: vp.planFingerprint,
      ...(vp.rootTable ? { rootTable: vp.rootTable } : {}),
      wireProjection: vp.wireProjection,
      ...(vp.projectedColumns ? { projectedColumns: filterColMap(vp.projectedColumns) } : {}),
      ...(vp.mandatoryColumns ? { mandatoryColumns: filterColMap(vp.mandatoryColumns) } : {}),
      ...(vp.prunedIncludes ? { prunedIncludes: vp.prunedIncludes } : {}),
      ...(vp.mergedInto ? { mergedInto: vp.mergedInto } : {}),
      ...(vp.recommendedOverscan !== undefined ? { recommendedOverscan: vp.recommendedOverscan } : {}),
      ...(vp.recommendedLimit !== undefined ? { recommendedLimit: vp.recommendedLimit } : {}),
    };
  }

  const mergedCuts: MergedCutPlan[] = bundle.mergedCuts.map((mc) => ({
    ...mc,
    unionProjectedColumns:
      mc.unionProjectedColumns === "*"
        ? "*"
        : (filterColMap(mc.unionProjectedColumns) ?? {}),
    clientRefinements: Object.fromEntries(
      Object.entries(mc.clientRefinements).map(([logicalName, ref]) => [
        logicalName,
        {
          ...ref,
          columns:
            ref.columns === "*"
              ? "*"
              : ref.columns.filter((c) => isVisible(mc.rootTable, c)),
        },
      ]),
    ),
  }));

  const payload = canonicalize({
    protocolVersion: bundle.protocolVersion,
    graphFingerprint: bundle.graphFingerprint,
    views,
    mergedCuts,
    relCountRewrites: bundle.relCountRewrites.map((rc) => ({
      ...rc,
      prunedChildColumns: rc.prunedChildColumns.filter((c) => isVisible(rc.childTable, c)),
    })),
    pushdownRewrites: [],
    sqlProjections: {},
    routeSsrPlans: bundle.routeSsrPlans,
  }) as Omit<CompiledPlanBundle, "bundleFingerprint">;

  return {
    ...payload,
    bundleFingerprint: sha256Hex(canonicalJson(payload)),
  };
}
