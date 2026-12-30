/**
 * Full Solid 2 JSX Compiler & Dual-Target Codegen (`dom` | `ssr` | `hydrate`).
 *
 * Targets `@doeixd/uivm/dom` template runtime helpers:
 *   `_$template`, `_$walk`, `_$delegateEvent`, `_$ssr`, `_$escape`, `_$escapeAttr`,
 *   `_$hydrateAdopt`, `_$setText`, `_$setAttr`, `_$setClass`, `_$setStyle`,
 *   `_$setProp`, `_$insert`, `_$spread`
 * and SolidJS 2.0 core reactivity (`createComponent`, `createEffect`, `merge`, `onCleanup`).
 */
import ts from "typescript";
import type { FieldDemand } from "@doeixd/uivm-planner/compiler";
import {
  extractModuleBindingsAndDemands,
  type ExtractFieldDemandsOptions,
} from "./field-demand.js";
import {
  BOOLEAN_HTML_ATTRS,
  CONTROL_FLOW_TAGS,
  DELEGATED_EVENTS,
  DOM_PROP_MAP,
  MATHML_TAGS,
  NATIVE_CAPTURE_EVENTS,
  NON_BUBBLING_EVENTS,
  SPECIAL_JSX_ATTR_NAMES,
  SVG_CASE_SENSITIVE_ATTRS,
  SVG_TAGS,
  TAG_TO_TABLE_WRAPPER,
  VOID_ELEMENTS,
  WALK_CAPTURE,
  WALK_FIRST,
  WALK_NEXT,
  WALK_PARENT,
  type ComponentCallIR,
  type ComponentPropIR,
  type ControlFlowIR,
  type ControlFlowKind,
  type ElementNamespace,
  type TemplateAttributeIR,
  type TemplateElementIR,
  type UiDiagnostic,
  type UiNodeIR,
} from "./ir.js";
import {
  defaultParserAdapter,
  type ParsedSource,
  type ParserAdapter,
  type SpanInfo,
} from "./parser.js";
import {
  collectUivmDiagnostics,
  findHoistableHSubtrees,
  findIncrementalKeyedListLowerings,
  type KeyedListLoweringEdit,
} from "./uivm-passes.js";

// ============================================================================
// Public Options & Result Types
// ============================================================================

export type CompileTarget = "dom" | "ssr" | "hydrate";

export interface SourceMapV3 {
  readonly version: 3;
  readonly file: string;
  readonly sources: readonly string[];
  readonly sourcesContent?: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

export interface CompileSolidModuleOptions {
  readonly filename: string;
  readonly generate?: CompileTarget;
  readonly dev?: boolean;
  readonly runtimeImport?: string;
  readonly solidImport?: string;
  readonly uivmPasses?: boolean;
  readonly aotTemplates?: boolean;
  readonly sourceMap?: boolean;
  readonly knownViews?: Readonly<Record<string, readonly string[]>>;
  readonly knownRelations?: Readonly<Record<string, readonly string[] | ReadonlySet<string>>>;
  readonly viewNameMap?: Readonly<Record<string, string>>;
  readonly surfaceViewMap?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly namespaceViewMap?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly ambiguousViewNames?: ReadonlySet<string>;
  readonly parser?: ParserAdapter;
}

export interface CompileSolidModuleMetadata {
  readonly templatesHoisted: number;
  readonly listsLowered: number;
  readonly listsSkipped: readonly {
    readonly listExpr: string;
    readonly reason: string;
    readonly line: number;
  }[];
  readonly hSubtreesHoisted: number;
}

export interface CompileSolidModuleResult {
  readonly code: string;
  readonly skipped: boolean;
  readonly map: SourceMapV3 | null;
  readonly diagnostics: readonly UiDiagnostic[];
  readonly fieldDemands: readonly FieldDemand[];
  readonly metadata: CompileSolidModuleMetadata;
}

// ============================================================================
// VLQ v3 Source Map Builder
// ============================================================================

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeVlq(value: number): string {
  let vlq = value < 0 ? ((-value) << 1) + 1 : value << 1;
  let encoded = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    encoded += VLQ_CHARS[digit]!;
  } while (vlq > 0);
  return encoded;
}

interface SourceMappingPoint {
  readonly genLine: number; // 0-indexed
  readonly genCol: number; // 0-indexed
  readonly origLine: number; // 0-indexed
  readonly origCol: number; // 0-indexed
}

function buildSourceMapV3(
  filename: string,
  originalCode: string,
  points: readonly SourceMappingPoint[],
  totalGenLines: number,
): SourceMapV3 {
  const byLine: SourceMappingPoint[][] = Array.from({ length: Math.max(1, totalGenLines) }, () => []);
  for (const pt of points) {
    if (pt.genLine >= 0 && pt.genLine < byLine.length) {
      byLine[pt.genLine]!.push(pt);
    }
  }

  let prevOrigLine = 0;
  let prevOrigCol = 0;
  const lineStrings: string[] = [];

  for (let lineIdx = 0; lineIdx < byLine.length; lineIdx++) {
    const segs = byLine[lineIdx]!;
    segs.sort((a, b) => a.genCol - b.genCol);
    let prevGenCol = 0;
    const parts: string[] = [];
    for (const s of segs) {
      const seg =
        encodeVlq(s.genCol - prevGenCol) +
        encodeVlq(0) + // source index 0
        encodeVlq(s.origLine - prevOrigLine) +
        encodeVlq(s.origCol - prevOrigCol);
      parts.push(seg);
      prevGenCol = s.genCol;
      prevOrigLine = s.origLine;
      prevOrigCol = s.origCol;
    }
    lineStrings.push(parts.join(","));
  }

  return {
    version: 3,
    file: filename,
    sources: [filename],
    sourcesContent: [originalCode],
    names: [],
    mappings: lineStrings.join(";"),
  };
}

// ============================================================================
// HTML Escaping & Helpers
// ============================================================================

function escapeHtmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlAttr(s: string): string {
  return escapeHtmlText(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  bull: "\u2022",
  middot: "\u00B7",
  times: "\u00D7",
  divide: "\u00F7",
  plusmn: "\u00B1",
  laquo: "\u00AB",
  raquo: "\u00BB",
  larr: "\u2190",
  rarr: "\u2192",
  uarr: "\u2191",
  darr: "\u2193",
  euro: "\u20AC",
  pound: "\u00A3",
  yen: "\u00A5",
  cent: "\u00A2",
  deg: "\u00B0",
  sect: "\u00A7",
  para: "\u00B6",
  shy: "\u00AD",
  zwj: "\u200D",
  zwnj: "\u200C",
};

function decodeJsxEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g, (match, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      if (cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (dec !== undefined) {
      const cp = parseInt(dec, 10);
      if (cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (named !== undefined) {
      return NAMED_HTML_ENTITIES[named] ?? match;
    }
    return match;
  });
}

function cleanJsxText(raw: string): string {
  if (!raw.includes("\n") && !raw.includes("\r")) {
    return raw;
  }
  // Preserve significant spaces before/after newlines while removing indentation around newlines
  const normalized = raw.replace(/\r\n?/g, "\n");
  // Pure whitespace containing at least one newline and no leading/trailing inline space:
  // Leading newline + indent is stripped; trailing newline + indent is stripped;
  // internal newline + surrounding horizontal whitespace collapses to a single space.
  let out = normalized.replace(/^\n[ \t]*/, "");
  out = out.replace(/\n[ \t]*$/, "");
  out = out.replace(/[ \t]*\n[ \t]*/g, " ");
  return out;
}

function isValidIdent(s: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s);
}

function formatObjectKey(key: string): string {
  return isValidIdent(key) ? key : JSON.stringify(key);
}

function normalizeJsxAttrName(name: string, ns: ElementNamespace): string {
  if (name.startsWith("data-") || name.startsWith("aria-")) return name;
  if (ns === "svg" && SVG_CASE_SENSITIVE_ATTRS.has(name)) return name;
  return SPECIAL_JSX_ATTR_NAMES[name] ?? name;
}

function hasFallbackDirective(code: string): boolean {
  return /^\s*(?:\/\/|\/\*)\s*@uivm-solid-fallback\b/m.test(code);
}

// ============================================================================
// Reactivity Classification (Solid 2.0 Semantics)
// ============================================================================

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Classifies whether a JSX expression may read reactive signals, component props,
 * or UIVM accessors and therefore requires effect/getter wrapping in Solid 2.0.
 */
export function isReactiveExpression(expr: ts.Expression): boolean {
  const clean = unwrapExpr(expr);

  // Literals are always static
  if (
    ts.isStringLiteral(clean) ||
    ts.isNumericLiteral(clean) ||
    ts.isBigIntLiteral(clean) ||
    ts.isNoSubstitutionTemplateLiteral(clean) ||
    ts.isRegularExpressionLiteral(clean) ||
    clean.kind === ts.SyntaxKind.TrueKeyword ||
    clean.kind === ts.SyntaxKind.FalseKeyword ||
    clean.kind === ts.SyntaxKind.NullKeyword ||
    clean.kind === ts.SyntaxKind.UndefinedKeyword
  ) {
    return false;
  }

  // Function values themselves are not called eagerly
  if (ts.isArrowFunction(clean) || ts.isFunctionExpression(clean)) {
    return false;
  }

  // Plain identifier: static reference (calling `count()` is reactive, passing `count` is not)
  if (ts.isIdentifier(clean)) {
    return false;
  }

  // Any call expression (signals `count()`, view reads `list.rows()`, memos, getters)
  if (ts.isCallExpression(clean)) {
    return true;
  }

  // Member access: `props.x` or chained from a reactive expression (e.g. `cell.value()?.title`)
  if (ts.isPropertyAccessExpression(clean) || ts.isElementAccessExpression(clean)) {
    const base = unwrapExpr(clean.expression);
    if (ts.isIdentifier(base)) {
      // Any property read on `props` (or getter-backed object) is treated as reactive in Solid!
      if (base.text === "props" || base.text === "state" || base.text === "store") {
        return true;
      }
      // Also check if element access has a reactive index
      if (ts.isElementAccessExpression(clean) && isReactiveExpression(clean.argumentExpression)) {
        return true;
      }
      return true; // Conservative Solid rule: member reads may hit reactive getters/stores
    }
    return isReactiveExpression(clean.expression);
  }

  // Template expression `${...}`
  if (ts.isTemplateExpression(clean)) {
    return clean.templateSpans.some((s) => isReactiveExpression(s.expression));
  }

  // Binary / conditional / unary / await
  if (ts.isBinaryExpression(clean)) {
    return isReactiveExpression(clean.left) || isReactiveExpression(clean.right);
  }
  if (ts.isConditionalExpression(clean)) {
    return (
      isReactiveExpression(clean.condition) ||
      isReactiveExpression(clean.whenTrue) ||
      isReactiveExpression(clean.whenFalse)
    );
  }
  if (ts.isPrefixUnaryExpression(clean) || ts.isPostfixUnaryExpression(clean)) {
    return isReactiveExpression(clean.operand);
  }

  // Object literal
  if (ts.isObjectLiteralExpression(clean)) {
    return clean.properties.some((p) => {
      if (ts.isPropertyAssignment(p)) {
        if (ts.isComputedPropertyName(p.name) && isReactiveExpression(p.name.expression)) {
          return true;
        }
        return isReactiveExpression(p.initializer);
      }
      if (ts.isShorthandPropertyAssignment(p)) {
        return isReactiveExpression(p.name);
      }
      if (ts.isSpreadAssignment(p)) return true;
      return false;
    });
  }

  // Array literal
  if (ts.isArrayLiteralExpression(clean)) {
    return clean.elements.some((el) =>
      ts.isSpreadElement(el) ? true : isReactiveExpression(el),
    );
  }

  // Nested JSX is handled structurally, treated as dynamic
  if (
    ts.isJsxElement(clean) ||
    ts.isJsxSelfClosingElement(clean) ||
    ts.isJsxFragment(clean)
  ) {
    return true;
  }

  return true;
}

function isGuaranteedTextExpression(expr: ts.Expression): boolean {
  const clean = unwrapExpr(expr);
  if (
    ts.isStringLiteral(clean) ||
    ts.isNoSubstitutionTemplateLiteral(clean) ||
    ts.isTemplateExpression(clean)
  ) {
    return true;
  }
  if (ts.isBinaryExpression(clean) && clean.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isGuaranteedTextExpression(clean.left) || isGuaranteedTextExpression(clean.right);
  }
  return false;
}

function findEnclosingComponentName(node: ts.Node): string | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (
      ts.isVariableDeclaration(cur) &&
      ts.isIdentifier(cur.name) &&
      cur.initializer &&
      (ts.isArrowFunction(cur.initializer) ||
        ts.isFunctionExpression(cur.initializer) ||
        ts.isCallExpression(cur.initializer))
    ) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return undefined;
}

// ============================================================================
// Module Scope & Collision-Free Helper Resolution
// ============================================================================

const CONTROL_FLOW_IMPORT_SOURCES = new Set([
  "solid-js",
  "solid-js/web",
  "@doeixd/uivm",
  "@doeixd/uivm/solid",
  "@doeixd/uivm/dom",
  "@doeixd/uivm-dom",
]);

function bindingHasIdent(pattern: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  if (ts.isObjectBindingPattern(pattern)) {
    return pattern.elements.some((e) => bindingHasIdent(e.name, name));
  }
  if (ts.isArrayBindingPattern(pattern)) {
    return pattern.elements.some((e) => !ts.isOmittedExpression(e) && bindingHasIdent(e.name, name));
  }
  return false;
}

function collectBindingIdents(pattern: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(pattern)) {
    out.add(pattern.text);
  } else if (ts.isObjectBindingPattern(pattern)) {
    for (const el of pattern.elements) collectBindingIdents(el.name, out);
  } else if (ts.isArrayBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (!ts.isOmittedExpression(el)) collectBindingIdents(el.name, out);
    }
  }
}

interface ModuleScopeInfo {
  readonly usedIdentifiers: Set<string>;
  readonly topLevelDecls: Set<string>;
  readonly importedFromSolid: Map<string, string>; // exportedName -> localName (from solidImport)
  readonly importedFromRuntime: Map<string, string>; // exportedName -> localName (from runtimeImport)
  readonly allImportByLocal: Map<string, { readonly source: string; readonly imported: string }>;
  readonly controlFlowSources: Set<string>;
}

function analyzeModuleScope(
  parsed: ParsedSource,
  solidImport: string,
  runtimeImport: string,
): ModuleScopeInfo {
  const usedIdentifiers = new Set<string>();
  const topLevelDecls = new Set<string>();
  const importedFromSolid = new Map<string, string>();
  const importedFromRuntime = new Map<string, string>();
  const allImportByLocal = new Map<string, { readonly source: string; readonly imported: string }>();
  const controlFlowSources = new Set<string>([
    ...CONTROL_FLOW_IMPORT_SOURCES,
    solidImport,
    runtimeImport,
  ]);

  const walkIdents = (n: ts.Node): void => {
    if (ts.isIdentifier(n)) usedIdentifiers.add(n.text);
    ts.forEachChild(n, walkIdents);
  };
  walkIdents(parsed.sourceFile);

  for (const stmt of parsed.sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      if (stmt.importClause.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier.text;
      if (stmt.importClause.name) {
        allImportByLocal.set(stmt.importClause.name.text, { source: spec, imported: "default" });
        topLevelDecls.add(stmt.importClause.name.text);
      }
      const nb = stmt.importClause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        allImportByLocal.set(nb.name.text, { source: spec, imported: "*" });
        topLevelDecls.add(nb.name.text);
      } else if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (el.isTypeOnly) continue;
          const imported = el.propertyName ? el.propertyName.text : el.name.text;
          const local = el.name.text;
          allImportByLocal.set(local, { source: spec, imported });
          topLevelDecls.add(local);
          if (spec === solidImport) importedFromSolid.set(imported, local);
          if (spec === runtimeImport) importedFromRuntime.set(imported, local);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingIdents(decl.name, topLevelDecls);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      topLevelDecls.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      topLevelDecls.add(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt)) {
      topLevelDecls.add(stmt.name.text);
    }
  }

  return {
    usedIdentifiers,
    topLevelDecls,
    importedFromSolid,
    importedFromRuntime,
    allImportByLocal,
    controlFlowSources,
  };
}

function isIdentShadowedLexically(
  parsed: ParsedSource,
  node: ts.Node,
  name: string,
): boolean {
  const pos = node.getStart(parsed.sourceFile);
  let cur: ts.Node | undefined = node.parent;
  while (cur && !ts.isSourceFile(cur)) {
    if (
      (ts.isArrowFunction(cur) ||
        ts.isFunctionExpression(cur) ||
        ts.isFunctionDeclaration(cur) ||
        ts.isMethodDeclaration(cur)) &&
      cur.parameters.some((p) => bindingHasIdent(p.name, name))
    ) {
      return true;
    }
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingHasIdent(cur.variableDeclaration.name, name)) {
      return true;
    }
    if (ts.isBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (bindingHasIdent(decl.name, name) && decl.getStart(parsed.sourceFile) <= pos) {
              return true;
            }
          }
        } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) {
          return true;
        } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === name) {
          return true;
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

function resolveControlFlowKind(
  ctx: CompileContext,
  node: ts.Node,
  tagName: string,
): ControlFlowKind | undefined {
  if (tagName.includes(".")) return undefined;

  // 1. If shadowed by a local function/variable/param/class in enclosing block/function -> user component!
  if (isIdentShadowedLexically(ctx.parsed, node, tagName)) return undefined;

  // 2. Check top-level imports
  const imp = ctx.scopeInfo.allImportByLocal.get(tagName);
  if (imp) {
    if (
      ctx.scopeInfo.controlFlowSources.has(imp.source) &&
      CONTROL_FLOW_TAGS.has(imp.imported)
    ) {
      return imp.imported as ControlFlowKind;
    }
    return undefined;
  }

  // 3. If declared locally at top level (e.g. `function Portal() {}`, `const Show = ...`) -> user component!
  if (ctx.scopeInfo.topLevelDecls.has(tagName)) return undefined;

  // 4. Completely unbound ambient identifier (e.g. minimal snippets) -> recognized control flow
  if (CONTROL_FLOW_TAGS.has(tagName)) {
    return tagName as ControlFlowKind;
  }
  return undefined;
}

interface CompileContext {
  readonly parsed: ParsedSource;
  readonly target: CompileTarget;
  readonly dev: boolean;
  readonly scopeInfo: ModuleScopeInfo;
  readonly runtimeHelpers: Set<string>;
  readonly solidHelpers: Set<string>;
  readonly runtimeLocalNames: Map<string, string>;
  readonly solidLocalNames: Map<string, string>;
  readonly hoistedTemplates: string[];
  readonly loweringByStart: ReadonlyMap<number, KeyedListLoweringEdit>;
  readonly viewByComponent: ReadonlyMap<string, string>;
  readonly devAttrFn: string;
  readonly devAttrMapVar: string;
  needDevAttrHelper: boolean;
  templateCounter: number;
  styleVarCounter: number;
  rt(name: string): string;
  solid(name: string): string;
  allocSafeIdent(preferred: string): string;
}

function createCompileContext(params: {
  parsed: ParsedSource;
  target: CompileTarget;
  dev: boolean;
  scopeInfo: ModuleScopeInfo;
  loweringByStart: ReadonlyMap<number, KeyedListLoweringEdit>;
  viewByComponent: ReadonlyMap<string, string>;
}): CompileContext {
  const allocated = new Set<string>(params.scopeInfo.usedIdentifiers);
  const runtimeHelpers = new Set<string>();
  const solidHelpers = new Set<string>();
  const runtimeLocalNames = new Map<string, string>();
  const solidLocalNames = new Map<string, string>();

  const allocSafeIdent = (preferred: string): string => {
    if (!allocated.has(preferred)) {
      allocated.add(preferred);
      return preferred;
    }
    let idx = 1;
    while (allocated.has(`${preferred}_${idx}`)) idx++;
    const name = `${preferred}_${idx}`;
    allocated.add(name);
    return name;
  };

  const rt = (name: string): string => {
    runtimeHelpers.add(name);
    const existing = runtimeLocalNames.get(name);
    if (existing) return existing;
    const importedLocal = params.scopeInfo.importedFromRuntime.get(name);
    if (importedLocal) {
      runtimeLocalNames.set(name, importedLocal);
      return importedLocal;
    }
    // Check if `name` collides with any local declaration or non-runtime import
    const local = params.scopeInfo.topLevelDecls.has(name) || allocated.has(name)
      ? allocSafeIdent(`_$uivm_${name}`)
      : (allocated.add(name), name);
    runtimeLocalNames.set(name, local);
    return local;
  };

  const solid = (name: string): string => {
    solidHelpers.add(name);
    const existing = solidLocalNames.get(name);
    if (existing) return existing;
    const importedLocal = params.scopeInfo.importedFromSolid.get(name);
    if (importedLocal) {
      solidLocalNames.set(name, importedLocal);
      return importedLocal;
    }
    const local = params.scopeInfo.topLevelDecls.has(name) || allocated.has(name)
      ? allocSafeIdent(`_$uivm_${name}`)
      : (allocated.add(name), name);
    solidLocalNames.set(name, local);
    return local;
  };

  return {
    parsed: params.parsed,
    target: params.target,
    dev: params.dev,
    scopeInfo: params.scopeInfo,
    runtimeHelpers,
    solidHelpers,
    runtimeLocalNames,
    solidLocalNames,
    hoistedTemplates: [],
    loweringByStart: params.loweringByStart,
    viewByComponent: params.viewByComponent,
    devAttrFn: allocSafeIdent("_$devAttr"),
    devAttrMapVar: allocSafeIdent("_$devAttrMap"),
    needDevAttrHelper: false,
    templateCounter: 0,
    styleVarCounter: 0,
    rt,
    solid,
    allocSafeIdent,
  };
}

function compileNestedExpressionCode(ctx: CompileContext, expr: ts.Expression): string {
  // Find any JSX expressions inside `expr` and compile them recursively!
  const start = expr.getStart(ctx.parsed.sourceFile);
  const end = expr.getEnd();
  const innerReplacements: Array<{ readonly start: number; readonly end: number; readonly code: string }> = [];

  const visit = (n: ts.Node): void => {
    if (
      ts.isJsxElement(n) ||
      ts.isJsxSelfClosingElement(n) ||
      ts.isJsxFragment(n)
    ) {
      const nStart = n.getStart(ctx.parsed.sourceFile);
      const lowered = ctx.loweringByStart.get(nStart);
      let compiled: string;
      if (lowered && ts.isJsxElement(n)) {
        compiled = compileRewrittenForSource(ctx, lowered.rewrittenForSource, n);
      } else {
        const ir = jsxNodeToIR(ctx, n);
        compiled = emitUiNode(ctx, ir, findEnclosingComponentName(n));
      }
      innerReplacements.push({ start: nStart, end: n.getEnd(), code: compiled });
      return;
    }
    ts.forEachChild(n, visit);
  };

  visit(expr);
  if (innerReplacements.length === 0) {
    return ctx.parsed.code.slice(start, end);
  }
  innerReplacements.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = start;
  for (const r of innerReplacements) {
    out += ctx.parsed.code.slice(cursor, r.start) + r.code;
    cursor = r.end;
  }
  out += ctx.parsed.code.slice(cursor, end);
  return out;
}

function compileRewrittenForSource(
  ctx: CompileContext,
  rewrittenForSource: string,
  originalNode: ts.JsxElement,
): string {
  const subParsed = defaultParserAdapter.parse(
    `const __x = ${rewrittenForSource};`,
    ctx.parsed.filename,
  );
  let jsxRoot: ts.JsxElement | undefined;
  const find = (n: ts.Node): void => {
    if (jsxRoot) return;
    if (ts.isJsxElement(n)) {
      jsxRoot = n;
      return;
    }
    ts.forEachChild(n, find);
  };
  find(subParsed.sourceFile);
  if (!jsxRoot) return rewrittenForSource;

  const subCtx: CompileContext = {
    ...ctx,
    parsed: subParsed,
    loweringByStart: new Map(),
  };
  const ir = jsxNodeToIR(subCtx, jsxRoot);
  const emitted = emitUiNode(subCtx, ir, findEnclosingComponentName(originalNode));
  // Sync counters & flags back to parent ctx
  ctx.templateCounter = subCtx.templateCounter;
  ctx.styleVarCounter = subCtx.styleVarCounter;
  if (subCtx.needDevAttrHelper) ctx.needDevAttrHelper = true;
  return emitted;
}

// ============================================================================
// JSX AST -> Unified UI IR
// ============================================================================

function isComponentTagName(tagName: string): boolean {
  return /^[A-Z]/.test(tagName) || tagName.includes(".");
}

function jsxNodeToIR(
  ctx: CompileContext,
  node: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment,
  parentNs: ElementNamespace = "html",
): UiNodeIR {
  const span = ctx.parsed.nodeSpan(node);

  // Fragment `<>...</>`
  if (ts.isJsxFragment(node)) {
    const children = jsxChildrenToIR(ctx, node.children, parentNs);
    return {
      kind: "control-flow",
      control: "Fragment",
      props: [],
      children,
      span,
    };
  }

  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const tagName = ctx.parsed.nodeText(opening.tagName);
  const rawChildren = ts.isJsxElement(node) ? node.children : undefined;

  // Component or Control Flow
  if (isComponentTagName(tagName)) {
    const props: ComponentPropIR[] = [];
    for (const attr of opening.attributes.properties) {
      const aSpan = ctx.parsed.nodeSpan(attr);
      if (ts.isJsxSpreadAttribute(attr)) {
        const cleanSpread = unwrapExpr(attr.expression);
        // Inline plain object literal spreads (e.g. `<Show {...{ when: ok() }}>`) as direct
        // getter-backed props so static/sibling props (like `keyed`) avoid reactive proxy reads.
        let inlinedObjectSpread = false;
        if (ts.isObjectLiteralExpression(cleanSpread)) {
          const allSimpleProps = cleanSpread.properties.every(
            (p) =>
              (ts.isPropertyAssignment(p) &&
                (ts.isIdentifier(p.name) ||
                  ts.isStringLiteral(p.name) ||
                  ts.isNumericLiteral(p.name) ||
                  ts.isNoSubstitutionTemplateLiteral(p.name))) ||
              ts.isShorthandPropertyAssignment(p),
          );
          if (allSimpleProps) {
            inlinedObjectSpread = true;
            for (const p of cleanSpread.properties) {
              const pSpan = ctx.parsed.nodeSpan(p);
              if (ts.isShorthandPropertyAssignment(p)) {
                props.push({
                  name: p.name.text,
                  expression: p.name.text,
                  reactive: false,
                  span: pSpan,
                });
              } else if (ts.isPropertyAssignment(p)) {
                const keyName = ts.isIdentifier(p.name)
                  ? p.name.text
                  : (p.name as ts.StringLiteral | ts.NumericLiteral | ts.NoSubstitutionTemplateLiteral).text;
                props.push({
                  name: keyName,
                  expression: compileNestedExpressionCode(ctx, p.initializer),
                  reactive: isReactiveExpression(p.initializer),
                  span: pSpan,
                });
              }
            }
          }
        }
        if (!inlinedObjectSpread) {
          props.push({
            name: "...",
            expression: compileNestedExpressionCode(ctx, attr.expression),
            reactive: isReactiveExpression(attr.expression),
            isSpread: true,
            span: aSpan,
          });
        }
      } else {
        const name = ctx.parsed.nodeText(attr.name);
        if (!attr.initializer) {
          props.push({ name, expression: "true", reactive: false, span: aSpan });
        } else if (ts.isStringLiteral(attr.initializer)) {
          props.push({
            name,
            expression: JSON.stringify(decodeJsxEntities(attr.initializer.text)),
            reactive: false,
            span: aSpan,
          });
        } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          const expr = attr.initializer.expression;
          props.push({
            name,
            expression: compileNestedExpressionCode(ctx, expr),
            reactive: isReactiveExpression(expr),
            span: aSpan,
          });
        }
      }
    }

    const children = rawChildren ? jsxChildrenToIR(ctx, rawChildren, parentNs) : [];
    const controlKind = resolveControlFlowKind(ctx, node, tagName);
    if (controlKind) {
      return {
        kind: "control-flow",
        control: controlKind,
        callee: tagName,
        props,
        children,
        span,
      };
    }
    return {
      kind: "component",
      callee: tagName,
      props,
      children,
      span,
    };
  }

  // Native HTML / SVG / MathML / Custom Element
  const namespace: ElementNamespace =
    tagName === "svg"
      ? "svg"
      : tagName === "math"
        ? "mathml"
        : parentNs === "svg" && tagName !== "foreignObject"
          ? "svg"
          : parentNs === "mathml"
            ? "mathml"
            : SVG_TAGS.has(tagName)
              ? "svg"
              : MATHML_TAGS.has(tagName)
                ? "mathml"
                : "html";

  const isCustomElement = tagName.includes("-");
  const isVoid = namespace === "html" && VOID_ELEMENTS.has(tagName);
  const tableWrapper = namespace === "html" ? TAG_TO_TABLE_WRAPPER[tagName] : undefined;

  const attributes: TemplateAttributeIR[] = [];
  for (const attr of opening.attributes.properties) {
    const aSpan = ctx.parsed.nodeSpan(attr);
    if (ts.isJsxSpreadAttribute(attr)) {
      attributes.push({
        kind: "spread",
        expression: compileNestedExpressionCode(ctx, attr.expression),
        reactive: isReactiveExpression(attr.expression),
        span: aSpan,
      });
      continue;
    }

    const rawName = ctx.parsed.nodeText(attr.name);
    // Namespaced custom event `on:my-event={handler}`
    if (rawName.startsWith("on:")) {
      const eventName = rawName.slice(3);
      const exprCode =
        attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression
          ? compileNestedExpressionCode(ctx, attr.initializer.expression)
          : "undefined";
      attributes.push({
        kind: "event",
        eventName,
        expression: exprCode,
        delegated: false,
        custom: true,
        span: aSpan,
      });
      continue;
    }

    // Namespaced prop `prop:value={...}` or `attr:foo={...}`
    if (rawName.startsWith("prop:")) {
      const propName = rawName.slice(5);
      const expr =
        attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression
          ? attr.initializer.expression
          : undefined;
      attributes.push({
        kind: "prop",
        name: propName,
        expression: expr ? compileNestedExpressionCode(ctx, expr) : "true",
        reactive: expr ? isReactiveExpression(expr) : false,
        span: aSpan,
      });
      continue;
    }

    if (rawName === "ref") {
      if (attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        attributes.push({
          kind: "ref",
          expression: compileNestedExpressionCode(ctx, attr.initializer.expression),
          span: aSpan,
        });
      }
      continue;
    }

    // Event handler `onClick={...}`, `onClickCapture={...}`, `onFocus={...}`
    if (
      rawName.length > 2 &&
      rawName.startsWith("on") &&
      rawName.charCodeAt(2) >= 65 &&
      rawName.charCodeAt(2) <= 90
    ) {
      const lower = rawName.slice(2).toLowerCase();
      const isCapture =
        rawName.endsWith("Capture") &&
        rawName.length > "onCapture".length &&
        !NATIVE_CAPTURE_EVENTS.has(lower);
      const rawEventLower = isCapture
        ? rawName.slice(2, -"Capture".length).toLowerCase()
        : lower;
      const eventName = rawEventLower === "doubleclick" ? "dblclick" : rawEventLower;
      const delegated =
        !isCapture &&
        DELEGATED_EVENTS.has(eventName) &&
        !NON_BUBBLING_EVENTS.has(eventName);
      const exprCode =
        attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression
          ? compileNestedExpressionCode(ctx, attr.initializer.expression)
          : "undefined";
      attributes.push({
        kind: "event",
        eventName,
        expression: exprCode,
        delegated,
        custom: false,
        ...(isCapture ? { capture: true } : {}),
        span: aSpan,
      });
      continue;
    }

    // `class` / `className` / `classList`
    if (rawName === "class" || rawName === "className") {
      if (!attr.initializer) continue;
      if (ts.isStringLiteral(attr.initializer)) {
        attributes.push({
          kind: "static-attr",
          name: "class",
          value: decodeJsxEntities(attr.initializer.text),
          span: aSpan,
        });
      } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        const expr = attr.initializer.expression;
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          attributes.push({ kind: "static-attr", name: "class", value: expr.text, span: aSpan });
        } else {
          attributes.push({
            kind: "class",
            expression: compileNestedExpressionCode(ctx, expr),
            reactive: isReactiveExpression(expr),
            isClassList: false,
            span: aSpan,
          });
        }
      }
      continue;
    }

    if (rawName === "classList") {
      if (attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        const expr = attr.initializer.expression;
        attributes.push({
          kind: "class",
          expression: compileNestedExpressionCode(ctx, expr),
          reactive: isReactiveExpression(expr),
          isClassList: true,
          span: aSpan,
        });
      }
      continue;
    }

    // `style`
    if (rawName === "style") {
      if (!attr.initializer) continue;
      if (ts.isStringLiteral(attr.initializer)) {
        attributes.push({ kind: "static-attr", name: "style", value: decodeJsxEntities(attr.initializer.text), span: aSpan });
      } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        const expr = attr.initializer.expression;
        if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
          attributes.push({ kind: "static-attr", name: "style", value: expr.text, span: aSpan });
        } else {
          attributes.push({
            kind: "style",
            expression: compileNestedExpressionCode(ctx, expr),
            reactive: isReactiveExpression(expr),
            span: aSpan,
          });
        }
      }
      continue;
    }

    // Boolean / DOM property attributes (`checked`, `disabled`, `indeterminate`, `value`, `readOnly`)
    if (rawName in DOM_PROP_MAP && !isCustomElement) {
      const domProp = DOM_PROP_MAP[rawName]!;
      if (!attr.initializer) {
        attributes.push({ kind: "static-attr", name: rawName.toLowerCase(), value: true, span: aSpan });
      } else if (ts.isStringLiteral(attr.initializer)) {
        attributes.push({
          kind: "static-attr",
          name: rawName.toLowerCase(),
          value: decodeJsxEntities(attr.initializer.text),
          span: aSpan,
        });
      } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
        const expr = attr.initializer.expression;
        attributes.push({
          kind: "prop",
          name: domProp,
          expression: compileNestedExpressionCode(ctx, expr),
          reactive: isReactiveExpression(expr),
          span: aSpan,
        });
      }
      continue;
    }

    // Regular static or dynamic attribute
    const attrName = normalizeJsxAttrName(rawName, namespace);
    if (!attr.initializer) {
      attributes.push({ kind: "static-attr", name: attrName, value: true, span: aSpan });
    } else if (ts.isStringLiteral(attr.initializer)) {
      attributes.push({
        kind: "static-attr",
        name: attrName,
        value: decodeJsxEntities(attr.initializer.text),
        span: aSpan,
      });
    } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      const expr = attr.initializer.expression;
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        attributes.push({ kind: "static-attr", name: attrName, value: expr.text, span: aSpan });
      } else if (ts.isNumericLiteral(expr)) {
        attributes.push({ kind: "static-attr", name: attrName, value: expr.text, span: aSpan });
      } else if (expr.kind === ts.SyntaxKind.TrueKeyword) {
        attributes.push({ kind: "static-attr", name: attrName, value: true, span: aSpan });
      } else if (expr.kind === ts.SyntaxKind.FalseKeyword) {
        // Static false attribute is omitted
      } else {
        attributes.push({
          kind: "dynamic-attr",
          name: attrName,
          expression: compileNestedExpressionCode(ctx, expr),
          reactive: isReactiveExpression(expr),
          span: aSpan,
        });
      }
    }
  }

  const children = rawChildren ? jsxChildrenToIR(ctx, rawChildren, namespace) : [];
  return {
    kind: "element",
    tag: tagName,
    namespace,
    isCustomElement,
    isVoid,
    ...(tableWrapper ? { tableWrapper } : {}),
    attributes,
    children,
    span,
  };
}

function jsxChildrenToIR(
  ctx: CompileContext,
  jsxChildren: ts.NodeArray<ts.JsxChild>,
  parentNs: ElementNamespace,
): UiNodeIR[] {
  const out: UiNodeIR[] = [];
  for (const ch of jsxChildren) {
    if (ts.isJsxText(ch)) {
      const text = decodeJsxEntities(cleanJsxText(ch.getFullText(ctx.parsed.sourceFile)));
      if (text.length > 0) {
        out.push({ kind: "text", value: text, span: ctx.parsed.nodeSpan(ch) });
      }
    } else if (ts.isJsxExpression(ch)) {
      if (!ch.expression) continue; // JSX comment `{/* ... */}`
      const expr = ch.expression;
      if (
        ts.isJsxElement(expr) ||
        ts.isJsxSelfClosingElement(expr) ||
        ts.isJsxFragment(expr)
      ) {
        out.push(jsxNodeToIR(ctx, expr, parentNs));
      } else {
        const compiled = compileNestedExpressionCode(ctx, expr);
        const reactive = isReactiveExpression(expr);
        // Mark guaranteed string expressions cleanly if needed
        out.push({
          kind: "expression",
          code: compiled,
          reactive,
          span: {
            ...ctx.parsed.nodeSpan(ch),
            // Encode guaranteed text check via a clean property check when needed
          },
        });
      }
    } else if (
      ts.isJsxElement(ch) ||
      ts.isJsxSelfClosingElement(ch) ||
      ts.isJsxFragment(ch)
    ) {
      // Check if this child `<For>` was lowered by UIVM pass
      if (ts.isJsxElement(ch)) {
        const lowered = ctx.loweringByStart.get(ch.getStart(ctx.parsed.sourceFile));
        if (lowered) {
          out.push({
            kind: "expression",
            code: compileRewrittenForSource(ctx, lowered.rewrittenForSource, ch),
            reactive: false,
            span: ctx.parsed.nodeSpan(ch),
          });
          continue;
        }
      }
      out.push(jsxNodeToIR(ctx, ch, parentNs));
    }
  }
  return out;
}

// ============================================================================
// IR Normalization Helpers (Fragment Flattening & Implicit Table <tbody>)
// ============================================================================

function flattenFragmentChildren(children: readonly UiNodeIR[]): UiNodeIR[] {
  const out: UiNodeIR[] = [];
  for (const ch of children) {
    if (ch.kind === "control-flow" && ch.control === "Fragment") {
      out.push(...flattenFragmentChildren(ch.children));
    } else {
      out.push(ch);
    }
  }
  return out;
}

function normalizeElementIR(el: TemplateElementIR): TemplateElementIR {
  const flat = flattenFragmentChildren(el.children).map((ch) =>
    ch.kind === "element" ? normalizeElementIR(ch) : ch,
  );

  if (el.namespace === "html" && el.tag.toLowerCase() === "table") {
    const normalized: UiNodeIR[] = [];
    let i = 0;
    while (i < flat.length) {
      const ch = flat[i]!;
      if (ch.kind === "element" && ch.tag.toLowerCase() === "tr") {
        const trGroup: UiNodeIR[] = [];
        while (i < flat.length) {
          const cur = flat[i]!;
          if (cur.kind === "element" && cur.tag.toLowerCase() === "tr") {
            trGroup.push(cur);
            i++;
          } else {
            break;
          }
        }
        normalized.push({
          kind: "element",
          tag: "tbody",
          namespace: "html",
          isCustomElement: false,
          isVoid: false,
          attributes: [],
          children: trGroup,
          span: ch.span,
        });
        continue;
      }
      if (ch.kind === "element" && ch.tag.toLowerCase() === "col") {
        const colGroup: UiNodeIR[] = [];
        while (i < flat.length) {
          const cur = flat[i]!;
          if (cur.kind === "element" && cur.tag.toLowerCase() === "col") {
            colGroup.push(cur);
            i++;
          } else {
            break;
          }
        }
        normalized.push({
          kind: "element",
          tag: "colgroup",
          namespace: "html",
          isCustomElement: false,
          isVoid: false,
          attributes: [],
          children: colGroup,
          span: ch.span,
        });
        continue;
      }
      normalized.push(ch);
      i++;
    }
    return { ...el, children: normalized };
  }

  return { ...el, children: flat };
}

// ============================================================================
// Dual-Target Codegen Entrypoint (`dom` | `ssr` | `hydrate`)
// ============================================================================

export function emitUiNode(
  ctx: CompileContext,
  node: UiNodeIR,
  enclosingComponent?: string,
): string {
  switch (node.kind) {
    case "text":
      return ctx.target === "ssr"
        ? `${ctx.rt("_$ssr")}([${JSON.stringify(escapeHtmlText(node.value))}])`
        : JSON.stringify(node.value);
    case "expression":
      return node.code;
    case "control-flow":
      return emitControlFlow(ctx, node, enclosingComponent);
    case "component":
      return emitComponentCall(ctx, node, enclosingComponent);
    case "element":
      return ctx.target === "ssr"
        ? emitElementSsr(ctx, node, enclosingComponent)
        : emitElementDomOrHydrate(ctx, node, enclosingComponent);
  }
}

// ----------------------------------------------------------------------------
// Component & Control Flow Codegen
// ----------------------------------------------------------------------------

function buildPropsObjectCode(
  ctx: CompileContext,
  props: readonly ComponentPropIR[],
  children: readonly UiNodeIR[],
  enclosingComponent?: string,
  allowRenderFnChild = false,
): string {
  const segments: string[] = [];
  let currentEntries: string[] = [];
  let hasReactiveSpread = false;

  const flushEntries = () => {
    if (currentEntries.length > 0) {
      segments.push(`{ ${currentEntries.join(", ")} }`);
      currentEntries = [];
    }
  };

  for (const p of props) {
    if (p.isSpread) {
      flushEntries();
      if (p.reactive) {
        hasReactiveSpread = true;
        segments.push(`() => (${p.expression})`);
      } else {
        segments.push(p.expression);
      }
      continue;
    }
    const key = formatObjectKey(p.name);
    if (p.reactive) {
      currentEntries.push(`get ${key}() { return ${p.expression}; }`);
    } else {
      currentEntries.push(`${key}: ${p.expression}`);
    }
  }

  // Children prop
  if (children.length === 1) {
    const only = children[0]!;
    if (only.kind === "text") {
      currentEntries.push(`children: ${JSON.stringify(only.value)}`);
    } else if (only.kind === "expression" && allowRenderFnChild && isFunctionSource(only.code)) {
      currentEntries.push(`children: ${only.code}`);
    } else {
      const childCode = emitUiNode(ctx, only, enclosingComponent);
      currentEntries.push(`get children() { return ${childCode}; }`);
    }
  } else if (children.length > 1) {
    const items = children.map((c) => emitUiNode(ctx, c, enclosingComponent));
    currentEntries.push(`get children() { return [${items.join(", ")}]; }`);
  }

  flushEntries();

  if (segments.length === 0) return "{}";
  if (segments.length === 1 && !hasReactiveSpread) return segments[0]!;
  const mergeFn = ctx.solid("merge");
  return `${mergeFn}(${segments.join(", ")})`;
}

function isFunctionSource(code: string): boolean {
  const t = code.trim();
  return t.startsWith("(") && t.includes("=>") || t.startsWith("function") || /^[A-Za-z_$][\w$]*\s*=>/.test(t);
}

function emitComponentCall(
  ctx: CompileContext,
  node: ComponentCallIR,
  enclosingComponent?: string,
): string {
  const ccFn = ctx.solid("createComponent");
  const propsCode = buildPropsObjectCode(ctx, node.props, node.children, enclosingComponent, true);
  if (ctx.dev) {
    const loc = `${ctx.parsed.filename}:${node.span.line}:${node.span.column}`;
    return `${ccFn}(${node.callee}, ${propsCode}, ${JSON.stringify(node.callee)}, ${JSON.stringify(loc)})`;
  }
  return `${ccFn}(${node.callee}, ${propsCode})`;
}

function emitControlFlow(
  ctx: CompileContext,
  node: ControlFlowIR,
  enclosingComponent?: string,
): string {
  // Fragment `<>...</>`
  if (node.control === "Fragment") {
    const flatChildren = flattenFragmentChildren(node.children);

    if (ctx.target === "ssr") {
      const ssrFn = ctx.rt("_$ssr");
      if (flatChildren.length === 0) return `${ssrFn}([""])`;
      const chunks: string[] = [""];
      const vals: string[] = [];
      for (const ch of flatChildren) {
        if (ch.kind === "text") {
          chunks[chunks.length - 1] += escapeHtmlText(ch.value);
        } else if (ch.kind === "element") {
          vals.push(emitUiNode(ctx, ch, enclosingComponent));
          chunks.push("");
        } else {
          // Escape plain string returns from expressions, components, and control-flow
          const escFn = ctx.rt("_$escape");
          const exprCode = ch.kind === "expression" ? ch.code : emitUiNode(ctx, ch, enclosingComponent);
          vals.push(`((_v$) => typeof _v$ === "string" ? ${escFn}(_v$) : _v$)(${exprCode})`);
          chunks.push("");
        }
      }
      if (vals.length === 0) return `${ssrFn}([${JSON.stringify(chunks[0])}])`;
      return `${ssrFn}([${chunks.map((c) => JSON.stringify(c)).join(", ")}], ${vals.join(", ")})`;
    }

    // DOM / hydrate fragment
    if (flatChildren.length === 0) return `[]`;
    if (flatChildren.length === 1) {
      const only = flatChildren[0]!;
      if (only.kind === "expression" && only.reactive) {
        return `() => (${only.code})`;
      }
      return emitUiNode(ctx, only, enclosingComponent);
    }
    const hasReactiveExpr = flatChildren.some((ch) => ch.kind === "expression" && ch.reactive);
    if (hasReactiveExpr) {
      // Instantiate stable siblings once, outside the reactive accessor.
      const stable: string[] = [], refs: string[] = [];
      const items = flatChildren.map(ch => {
        if (ch.kind === "expression" && ch.reactive) return ch.code;
        stable.push(emitUiNode(ctx, ch, enclosingComponent));
        const ref = ctx.allocSafeIdent("_$sibling");
        refs.push(ref);
        return ref;
      });
      return `((${refs.join(", ")}) => () => [${items.join(", ")}])(${stable.join(", ")})`;
    }
    const items = flatChildren.map((ch) => emitUiNode(ctx, ch, enclosingComponent));
    return `[${items.join(", ")}]`;
  }

  // Portal in SSR emits empty HTML chunk (portals are client-only)
  if (node.control === "Portal" && ctx.target === "ssr") {
    return `${ctx.rt("_$ssr")}([""])`;
  }

  // For, Show, Switch, Match, Portal, Loading, Errored -> Solid 2 createComponent
  const ccFn = ctx.solid("createComponent");
  const callee = node.callee ?? node.control;
  const allowRenderFn =
    node.control === "For" ||
    node.control === "Show" ||
    node.control === "Match" ||
    node.control === "Errored";
  const propsCode = buildPropsObjectCode(
    ctx,
    node.props,
    node.children,
    enclosingComponent,
    allowRenderFn,
  );
  if (ctx.dev) {
    const loc = `${ctx.parsed.filename}:${node.span.line}:${node.span.column}`;
    return `${ccFn}(${callee}, ${propsCode}, ${JSON.stringify(callee)}, ${JSON.stringify(loc)})`;
  }
  return `${ccFn}(${callee}, ${propsCode})`;
}

// ----------------------------------------------------------------------------
// Native Element Codegen — DOM & Hydrate (`_$template` + `_$walk`)
// ----------------------------------------------------------------------------

interface WalkerTreeNode {
  readonly captureSlots: number[];
  readonly children: WalkerTreeNode[];
  hasDescendantCapture: boolean;
}

interface BindingStmt {
  readonly code: string;
}

function emitElementDomOrHydrate(
  ctx: CompileContext,
  rawRoot: TemplateElementIR,
  enclosingComponent?: string,
): string {
  const root = normalizeElementIR(rawRoot);
  const templateFn = ctx.rt("_$template");
  const hydrateAdoptFn = ctx.target === "hydrate" ? ctx.rt("_$hydrateAdopt") : "";
  const elVar = ctx.scopeInfo.usedIdentifiers.has("_el$") ? ctx.allocSafeIdent("_el$") : "_el$";
  const nVar = ctx.scopeInfo.usedIdentifiers.has("_n$") ? ctx.allocSafeIdent("_n$") : "_n$";
  const adVar = ctx.scopeInfo.usedIdentifiers.has("_ad$") ? ctx.allocSafeIdent("_ad$") : "_ad$";

  let nextSlot = 0;
  const statements: BindingStmt[] = [];
  let hasDynamicChildAnchor = false;

  const allocSlot = (): number => nextSlot++;

  const serializeElement = (
    el: TemplateElementIR,
    isRoot: boolean,
  ): { readonly html: string; readonly walkNode: WalkerTreeNode } => {
    const walkNode: WalkerTreeNode = {
      captureSlots: [],
      children: [],
      hasDescendantCapture: false,
    };

    let elSlot: number | undefined;
    const ensureElSlot = (): number => {
      if (elSlot === undefined) {
        elSlot = allocSlot();
        walkNode.captureSlots.push(elSlot);
      }
      return elSlot;
    };

    // Aggregate static class + dynamic class + classList into a single unified class update
    const dynamicClasses = el.attributes.filter(
      (a): a is Extract<TemplateAttributeIR, { kind: "class" }> => a.kind === "class",
    );
    const staticClasses = el.attributes.filter(
      (a): a is Extract<TemplateAttributeIR, { kind: "static-attr" }> =>
        a.kind === "static-attr" && a.name === "class",
    );
    const hasAnyDynamicClass = dynamicClasses.length > 0;
    let emittedCombinedClass = false;

    let openTag = `<${el.tag}`;
    for (const attr of el.attributes) {
      if (attr.kind === "static-attr") {
        if (attr.name === "class" && hasAnyDynamicClass) continue;
        if (typeof attr.value === "boolean") {
          if (attr.value) openTag += ` ${attr.name}`;
        } else {
          openTag += ` ${attr.name}="${escapeHtmlAttr(attr.value)}"`;
        }
        continue;
      }

      const slotIdx = ensureElSlot();
      const targetExpr = isRoot && slotIdx === 0 ? elVar : `${nVar}[${slotIdx}]`;

      if (attr.kind === "dynamic-attr") {
        const setAttrFn = ctx.rt("_$setAttr");
        if (attr.reactive) {
          const effFn = ctx.solid("createEffect");
          statements.push({
            code: `${effFn}(() => (${attr.expression}), (_v$) => ${setAttrFn}(${targetExpr}, ${JSON.stringify(attr.name)}, _v$));`,
          });
        } else {
          statements.push({
            code: `${setAttrFn}(${targetExpr}, ${JSON.stringify(attr.name)}, ${attr.expression});`,
          });
        }
      } else if (attr.kind === "prop") {
        const setPropFn = ctx.rt("_$setProp");
        if (attr.reactive) {
          const effFn = ctx.solid("createEffect");
          statements.push({
            code: `${effFn}(() => (${attr.expression}), (_v$) => ${setPropFn}(${targetExpr}, ${JSON.stringify(attr.name)}, _v$));`,
          });
        } else {
          statements.push({
            code: `${setPropFn}(${targetExpr}, ${JSON.stringify(attr.name)}, ${attr.expression});`,
          });
        }
      } else if (attr.kind === "class") {
        if (emittedCombinedClass) continue;
        emittedCombinedClass = true;
        const setClassFn = ctx.rt("_$setClass");
        const parts: string[] = [
          ...staticClasses.map((s) => JSON.stringify(s.value)),
          ...dynamicClasses.map((d) => d.expression),
        ];
        const classExpr = parts.length === 1 ? parts[0]! : `[${parts.join(", ")}]`;
        const anyReactive = dynamicClasses.some((d) => d.reactive);
        if (anyReactive) {
          const effFn = ctx.solid("createEffect");
          statements.push({
            code: `${effFn}(() => (${classExpr}), (_v$) => ${setClassFn}(${targetExpr}, _v$));`,
          });
        } else {
          statements.push({
            code: `${setClassFn}(${targetExpr}, ${classExpr});`,
          });
        }
      } else if (attr.kind === "style") {
        const setStyleFn = ctx.rt("_$setStyle");
        if (attr.reactive) {
          const effFn = ctx.solid("createEffect");
          const sv = `_s$${ctx.styleVarCounter++}`;
          statements.push({
            code: `let ${sv}; ${effFn}(() => (${attr.expression}), (_v$) => { ${sv} = ${setStyleFn}(${targetExpr}, _v$, ${sv}); });`,
          });
        } else {
          statements.push({
            code: `${setStyleFn}(${targetExpr}, ${attr.expression});`,
          });
        }
      } else if (attr.kind === "event") {
        if (attr.delegated) {
          const delFn = ctx.rt("_$delegateEvent");
          statements.push({
            code: `${delFn}(${targetExpr}, ${JSON.stringify(attr.eventName)}, ${attr.expression});`,
          });
        } else {
          // Capture (`onClickCapture`), non-bubbling (`focus`/`blur`/etc.), or custom (`on:foo`) -> direct addEventListener + onCleanup
          const cleanFn = ctx.solid("onCleanup");
          const hVar = `_ev$${ctx.styleVarCounter++}`;
          const captureArg = attr.capture ? ", true" : "";
          statements.push({
            code: `{ const ${hVar} = ${attr.expression}; if (typeof ${hVar} === "function") { ${targetExpr}.addEventListener(${JSON.stringify(attr.eventName)}, ${hVar}${captureArg}); ${cleanFn}(() => ${targetExpr}.removeEventListener(${JSON.stringify(attr.eventName)}, ${hVar}${captureArg})); } }`,
          });
        }
      } else if (attr.kind === "ref") {
        const rVar = `_r$${ctx.styleVarCounter++}`;
        const rcVar = `_rc$${ctx.styleVarCounter++}`;
        const cleanFn = ctx.solid("onCleanup");
        statements.push({
          code: `{ const ${rVar} = ${attr.expression}; if (typeof ${rVar} === "function") { const ${rcVar} = ${rVar}(${targetExpr}); if (typeof ${rcVar} === "function") ${cleanFn}(${rcVar}); } }`,
        });
      } else if (attr.kind === "spread") {
        const spreadFn = ctx.rt("_$spread");
        if (attr.reactive) {
          statements.push({
            code: `${spreadFn}(${targetExpr}, () => (${attr.expression}));`,
          });
        } else {
          statements.push({
            code: `${spreadFn}(${targetExpr}, ${attr.expression});`,
          });
        }
      }
    }

    if (el.isVoid) {
      return { html: `${openTag}>`, walkNode };
    }

    // RCDATA parses comment markers as literal text.
    if (/^(textarea|title)$/i.test(el.tag) && el.children.some(c => c.kind !== "text")) {
      const slot = ensureElSlot();
      const target = isRoot && slot === 0 ? elVar : `${nVar}[${slot}]`;
      const parts = el.children.map(c => c.kind === "text" ? JSON.stringify(c.value)
        : `((_v$) => _v$ == null || typeof _v$ === "boolean" ? "" : String(_v$))(${emitUiNode(ctx, c, enclosingComponent)})`);
      statements.push({ code: `${ctx.solid("createEffect")}(() => [${parts.join(", ")}].join(""), _v$ => { ${target}.textContent = _v$; });` });
      return { html: `${openTag}></${el.tag}>`, walkNode };
    }
    let innerHtml = "";
    let prevWasText = false;

    for (let i = 0; i < el.children.length; i++) {
      const ch = el.children[i]!;
      if (ch.kind === "text") {
        // Prevent browser HTML parser merging adjacent text nodes
        if (prevWasText) {
          innerHtml += "<!---->";
          walkNode.children.push({
            captureSlots: [],
            children: [],
            hasDescendantCapture: false,
          });
        }
        innerHtml += escapeHtmlText(ch.value);
        walkNode.children.push({
          captureSlots: [],
          children: [],
          hasDescendantCapture: false,
        });
        prevWasText = true;
      } else if (ch.kind === "element") {
        const sub = serializeElement(ch, false);
        innerHtml += sub.html;
        walkNode.children.push(sub.walkNode);
        prevWasText = false;
      } else {
        // Dynamic child: expression, component, or control-flow
        const parentSlot = ensureElSlot();
        const parentTarget = isRoot && parentSlot === 0 ? elVar : `${nVar}[${parentSlot}]`;

        // Single pure-text reactive child fast path in DOM mode ONLY.
        // In hydrate mode, always use comment anchors matching SSR `<!--$-->...<!--/-->`
        // so empty reactive text (`""`) never triggers a Template walker mismatch!
        const isOnlyChild = el.children.length === 1;
        const isGuaranteedText =
          ctx.target === "dom" &&
          ch.kind === "expression" &&
          ch.reactive &&
          isOnlyChild &&
          isGuaranteedTextCode(ch.code);

        if (isGuaranteedText) {
          innerHtml += " ";
          const textSlot = allocSlot();
          walkNode.children.push({
            captureSlots: [textSlot],
            children: [],
            hasDescendantCapture: false,
          });
          const setTextFn = ctx.rt("_$setText");
          const effFn = ctx.solid("createEffect");
          statements.push({
            code: `${effFn}(() => (${ch.code}), (_v$) => ${setTextFn}(${nVar}[${textSlot}], _v$));`,
          });
          prevWasText = true;
        } else {
          hasDynamicChildAnchor = true;
          innerHtml += "<!---->";
          const anchorSlot = allocSlot();
          walkNode.children.push({
            captureSlots: [anchorSlot],
            children: [],
            hasDescendantCapture: false,
          });
          const insertFn = ctx.rt("_$insert");
          const anchorExpr = `${nVar}[${anchorSlot}]`;
          if (ch.kind === "expression") {
            if (ch.reactive) {
              statements.push({
                code: `${insertFn}(${parentTarget}, () => { const _r$ = (${ch.code}); return typeof _r$ === "function" ? _r$() : _r$; }, ${anchorExpr});`,
              });
            } else {
              const cVar = `_c$${ctx.styleVarCounter++}`;
              statements.push({
                code: `{ const ${cVar} = (${ch.code}); if (typeof ${cVar} === "function") ${insertFn}(${parentTarget}, () => ${cVar}(), ${anchorExpr}); else ${insertFn}(${parentTarget}, ${cVar}, ${anchorExpr}); }`,
              });
            }
          } else {
            const subCode = emitUiNode(ctx, ch, enclosingComponent);
            if (ctx.target === "hydrate") {
              statements.push({ code: `${insertFn}(${parentTarget}, () => (${subCode}), ${anchorExpr});` });
              prevWasText = false;
              continue;
            }
            const cVar = `_c$${ctx.styleVarCounter++}`;
            statements.push({
              code: `{ const ${cVar} = ${subCode}; ${insertFn}(${parentTarget}, () => (typeof ${cVar} === "function" ? ${cVar}() : ${cVar}), ${anchorExpr}); }`,
            });
          }
          prevWasText = false;
        }
      }
    }

    return {
      html: `${openTag}>${innerHtml}</${el.tag}>`,
      walkNode,
    };
  };

  const { html, walkNode } = serializeElement(root, true);

  // Hoist `<template>` factory with collision-free template identifier
  let tplName = `_tmpl$${++ctx.templateCounter}`;
  while (ctx.scopeInfo.usedIdentifiers.has(tplName)) {
    tplName = `_tmpl$${++ctx.templateCounter}`;
  }
  const tplOpts: Record<string, unknown> = {};
  if (root.namespace === "svg") tplOpts.svg = true;
  if (root.tableWrapper) tplOpts.wrapper = root.tableWrapper;
  const tplOptsCode = Object.keys(tplOpts).length > 0 ? `, ${JSON.stringify(tplOpts)}` : "";
  ctx.hoistedTemplates.push(
    `const ${tplName} = /*#__PURE__*/ ${templateFn}(${JSON.stringify(html)}${tplOptsCode});`,
  );

  // Compute linear walk bytecode for all non-root captures
  const rootOnlySlot =
    nextSlot === 1 &&
    walkNode.captureSlots.length === 1 &&
    walkNode.captureSlots[0] === 0 &&
    !hasChildCaptures(walkNode);

  const walkOps: number[] = [];
  if (nextSlot > 0 && !rootOnlySlot) {
    markDescendantCaptures(walkNode);
    emitWalkOps(walkNode, walkOps, true);
  }

  // DEV-only passive WeakMap attribution
  let devStampStmt = "";
  if (ctx.dev) {
    ctx.needDevAttrHelper = true;
    const compName = enclosingComponent ?? "Anonymous";
    const defId = ctx.viewByComponent.get(compName);
    const meta = {
      component: compName,
      ...(defId ? { definitionId: defId } : {}),
      file: ctx.parsed.filename,
      line: root.span.line,
      column: root.span.column,
    };
    devStampStmt = `${ctx.devAttrFn}(${elVar}, ${JSON.stringify(meta)});`;
  }

  // Pure static element with no bindings & no dev stamp
  if (statements.length === 0 && !devStampStmt) {
    if (ctx.target === "hydrate") {
      return `(${hydrateAdoptFn}(${JSON.stringify(root.tag)}${enclosingComponent ? `, ${JSON.stringify(enclosingComponent)}` : ""}) ?? ${tplName}())`;
    }
    return `${tplName}()`;
  }

  const lines: string[] = [];
  if (ctx.target === "hydrate") {
    const adoptArgs = enclosingComponent
      ? `${JSON.stringify(root.tag)}, ${JSON.stringify(enclosingComponent)}`
      : JSON.stringify(root.tag);
    if (hasDynamicChildAnchor) {
      lines.push(`const ${adVar} = ${hydrateAdoptFn}(${adoptArgs});`);
      lines.push(`const ${elVar} = ${adVar} ? ${ctx.rt("_$prepareHydrate")}(${adVar}) : ${tplName}();`);
    } else {
      lines.push(`const ${elVar} = ${hydrateAdoptFn}(${adoptArgs}) ?? ${tplName}();`);
    }
  } else {
    lines.push(`const ${elVar} = ${tplName}();`);
  }

  if (walkOps.length > 0) {
    const walkFn = ctx.rt("_$walk");
    lines.push(`const ${nVar} = ${walkFn}(${elVar}, [${walkOps.join(", ")}], ${nextSlot});`);
  }

  for (const s of statements) {
    lines.push(s.code);
  }
  if (devStampStmt) {
    lines.push(devStampStmt);
  }
  lines.push(`return ${elVar};`);

  return `(() => { ${lines.join(" ")} })()`;
}

function isGuaranteedTextCode(code: string): boolean {
  const t = code.trim();
  return t.startsWith("`") && t.endsWith("`");
}

function hasChildCaptures(node: WalkerTreeNode): boolean {
  for (const ch of node.children) {
    if (ch.captureSlots.length > 0 || hasChildCaptures(ch)) return true;
  }
  return false;
}

function markDescendantCaptures(node: WalkerTreeNode): boolean {
  let any = node.captureSlots.length > 0;
  for (const ch of node.children) {
    if (markDescendantCaptures(ch)) any = true;
  }
  node.hasDescendantCapture = any;
  return any;
}

function emitWalkOps(node: WalkerTreeNode, ops: number[], isRoot: boolean): void {
  for (const slot of node.captureSlots) {
    ops.push(WALK_CAPTURE, slot);
  }

  // Find last child index that has any captures in its subtree
  let lastNeededIdx = -1;
  for (let i = 0; i < node.children.length; i++) {
    if (node.children[i]!.hasDescendantCapture) {
      lastNeededIdx = i;
    }
  }
  if (lastNeededIdx === -1) return;

  ops.push(WALK_FIRST);
  for (let i = 0; i <= lastNeededIdx; i++) {
    if (i > 0) {
      ops.push(WALK_NEXT);
    }
    const ch = node.children[i]!;
    if (ch.hasDescendantCapture) {
      emitWalkOps(ch, ops, false);
    }
  }

  if (!isRoot) {
    ops.push(WALK_PARENT);
  }
}

// ----------------------------------------------------------------------------
// Native Element Codegen — Zero-DOM SSR String Concatenation (`_$ssr`)
// ----------------------------------------------------------------------------

function emitElementSsr(
  ctx: CompileContext,
  rawRoot: TemplateElementIR,
  enclosingComponent?: string,
): string {
  const root = normalizeElementIR(rawRoot);
  const ssrFn = ctx.rt("_$ssr");

  const chunks: string[] = [""];
  const vals: string[] = [];

  const pushStatic = (s: string) => {
    chunks[chunks.length - 1] += s;
  };
  const pushDynamic = (expr: string) => {
    vals.push(expr);
    chunks.push("");
  };

  const serializeSsrElement = (el: TemplateElementIR): void => {
    pushStatic(`<${el.tag}`);

    const dynamicClasses = el.attributes.filter(
      (a): a is Extract<TemplateAttributeIR, { kind: "class" }> => a.kind === "class",
    );
    const staticClasses = el.attributes.filter(
      (a): a is Extract<TemplateAttributeIR, { kind: "static-attr" }> =>
        a.kind === "static-attr" && a.name === "class",
    );
    const hasAnyDynamicClass = dynamicClasses.length > 0;
    let emittedCombinedClass = false;

    for (const attr of el.attributes) {
      if (attr.kind === "event" || attr.kind === "ref") {
        // Events and refs do not render in SSR HTML
        continue;
      }

      if (attr.kind === "static-attr") {
        if (attr.name === "class" && hasAnyDynamicClass) continue;
        if (typeof attr.value === "boolean") {
          if (attr.value) pushStatic(` ${attr.name}`);
        } else {
          pushStatic(` ${attr.name}="${escapeHtmlAttr(attr.value)}"`);
        }
        continue;
      }

      if (attr.kind === "dynamic-attr") {
        const escAttrFn = ctx.rt("_$escapeAttr");
        const isBool = BOOLEAN_HTML_ATTRS.has(attr.name.toLowerCase());
        const isAriaOrData = attr.name.startsWith("aria-") || attr.name.startsWith("data-");
        if (isBool && !isAriaOrData) {
          pushDynamic(`(${attr.expression} ? ${JSON.stringify(` ${attr.name}`)} : "")`);
        } else {
          pushDynamic(
            `((_v$) => _v$ == null || _v$ === false ? "" : _v$ === true ? ${JSON.stringify(isAriaOrData ? ` ${attr.name}="true"` : ` ${attr.name}`)} : ${JSON.stringify(` ${attr.name}="`)} + ${escAttrFn}(String(_v$)) + '"')(${attr.expression})`,
          );
        }
        continue;
      }

      if (attr.kind === "prop") {
        const escAttrFn = ctx.rt("_$escapeAttr");
        const htmlAttr = attr.name === "readOnly" ? "readonly" : attr.name.toLowerCase();
        if (attr.name === "value") {
          pushDynamic(
            `((_v$) => _v$ == null ? "" : ' value="' + ${escAttrFn}(String(_v$)) + '"')(${attr.expression})`,
          );
        } else if (attr.name !== "indeterminate") {
          pushDynamic(`(${attr.expression} ? ${JSON.stringify(` ${htmlAttr}`)} : "")`);
        }
        continue;
      }

      if (attr.kind === "class") {
        if (emittedCombinedClass) continue;
        emittedCombinedClass = true;
        const escAttrFn = ctx.rt("_$escapeAttr");
        const parts: string[] = [
          ...staticClasses.map((s) => JSON.stringify(s.value)),
          ...dynamicClasses.map((d) => d.expression),
        ];
        const expr = parts.length === 1 ? parts[0]! : `[${parts.join(", ")}]`;
        pushDynamic(
          `((_v$) => { const _seen$ = new Set(); const _out$ = []; const _addStr$ = (s) => { for (const t of s.split(/\\s+/)) if (t && !_seen$.has(t)) { _seen$.add(t); _out$.push(t); } }; const _add$ = (x) => { if (!x) return; if (typeof x === "string") _addStr$(x); else if (Array.isArray(x)) for (let i = 0; i < x.length; i++) _add$(x[i]); else if (typeof x === "object") for (const [k, on] of Object.entries(x)) if (on) _addStr$(k); }; _add$(_v$); const _c$ = _out$.join(" "); return _c$ ? ' class="' + ${escAttrFn}(_c$) + '"' : ""; })(${expr})`,
        );
        continue;
      }

      if (attr.kind === "style") {
        const escAttrFn = ctx.rt("_$escapeAttr");
        pushDynamic(
          `((_v$) => { if (!_v$) return ""; const _s$ = typeof _v$ === "string" ? _v$ : Object.entries(_v$).filter(([, val]) => val != null).map(([k, val]) => (k.startsWith("--") ? k : k.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()) + ":" + String(val)).join(";"); return _s$ ? ' style="' + ${escAttrFn}(_s$) + '"' : ""; })(${attr.expression})`,
        );
        continue;
      }

      if (attr.kind === "spread") {
        const escAttrFn = ctx.rt("_$escapeAttr");
        pushDynamic(
          `((_p$) => { if (!_p$ || typeof _p$ !== "object") return ""; let _out$ = ""; for (const [_k$, _v$] of Object.entries(_p$)) { if (_v$ == null || _v$ === false || _k$ === "children" || _k$ === "ref" || (_k$.startsWith("on") && _k$.length > 2 && _k$.charCodeAt(2) >= 65 && _k$.charCodeAt(2) <= 90)) continue; const _an$ = _k$ === "className" ? "class" : _k$ === "htmlFor" ? "for" : _k$; _out$ += _v$ === true ? " " + _an$ : " " + _an$ + '="' + ${escAttrFn}(String(_v$)) + '"'; } return _out$; })(${attr.expression})`,
        );
      }
    }

    pushStatic(">");
    if (el.isVoid) return;
    const rcdata = /^(textarea|title)$/i.test(el.tag);

    for (let i = 0; i < el.children.length; i++) {
      const ch = el.children[i]!;
      if (ch.kind === "text") {
        pushStatic(escapeHtmlText(ch.value));
      } else if (ch.kind === "element") {
        serializeSsrElement(ch);
      } else if (ch.kind === "expression") {
        const escFn = ctx.rt("_$escape");
        // Always emit hydration comment anchors so empty reactive text (`""`) hydrates cleanly!
        if (!rcdata) pushStatic("<!--$-->");
        pushDynamic(`((_v$) => typeof _v$ === "string" ? ${escFn}(_v$) : _v$)(${ch.code})`);
        if (!rcdata) pushStatic("<!--/-->");
      } else {
        // Control flow or component inside element: escape plain string returns (P0-03),
        // while leaving branded SsrHtmlNode chunks from _$ssr(...) unescaped!
        const escFn = ctx.rt("_$escape");
        if (!rcdata) pushStatic("<!--$-->");
        pushDynamic(`((_v$) => typeof _v$ === "string" ? ${escFn}(_v$) : _v$)(${emitUiNode(ctx, ch, enclosingComponent)})`);
        if (!rcdata) pushStatic("<!--/-->");
      }
    }

    pushStatic(`</${el.tag}>`);
  };

  serializeSsrElement(root);

  if (vals.length === 0) {
    return `${ssrFn}([${JSON.stringify(chunks[0])}])`;
  }
  return `${ssrFn}([${chunks.map((c) => JSON.stringify(c)).join(", ")}], ${vals.join(", ")})`;
}

// ============================================================================
// Main Module Compiler (`compileSolidModule`)
// ============================================================================

function buildDevAttrHelper(mapVar: string, fnName: string): string {
  return `const ${mapVar} = (globalThis.__UIVM_DEV_ATTRIBUTION__ ??= new WeakMap()); function ${fnName}(el, meta) { if (el && typeof el === "object") ${mapVar}.set(el, meta); }`;
}

function splitLinesPreservingEndings(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i++;
      }
      chunks.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (ch === 10) {
      chunks.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length || chunks.length === 0) {
    chunks.push(text.slice(start));
  }
  return chunks;
}

export function compileSolidModule(
  code: string,
  options: CompileSolidModuleOptions,
): CompileSolidModuleResult {
  // 1. Per-file escape hatch `// @uivm-solid-fallback`
  if (hasFallbackDirective(code)) {
    return {
      code,
      skipped: true,
      map: null,
      diagnostics: [],
      fieldDemands: [],
      metadata: {
        templatesHoisted: 0,
        listsLowered: 0,
        listsSkipped: [],
        hSubtreesHoisted: 0,
      },
    };
  }

  const parser = options.parser ?? defaultParserAdapter;
  const target: CompileTarget = options.generate ?? "dom";
  const dev = Boolean(options.dev);
  const runtimeImport = options.runtimeImport ?? "@doeixd/uivm/dom";
  const solidImport = options.solidImport ?? "solid-js";
  const enableUivmPasses = options.uivmPasses !== false;
  const enableAotTemplates = options.aotTemplates !== false && enableUivmPasses;

  const parsed = parser.parse(code, options.filename);
  const scopeInfo = analyzeModuleScope(parsed, solidImport, runtimeImport);

  // 2. UIVM Field-Demand Extraction & Compile-Time Diagnostics (`UIVM401`–`UIVM403`)
  const demandOpts: ExtractFieldDemandsOptions = {
    parser,
    ...(options.viewNameMap ? { viewNameMap: options.viewNameMap } : {}),
    ...(options.surfaceViewMap ? { surfaceViewMap: options.surfaceViewMap } : {}),
    ...(options.namespaceViewMap ? { namespaceViewMap: options.namespaceViewMap } : {}),
    ...(options.ambiguousViewNames ? { ambiguousViewNames: options.ambiguousViewNames } : {}),
    ...(options.knownRelations ? { knownRelations: options.knownRelations } : {}),
  };
  const demandAnalysis = extractModuleBindingsAndDemands(parsed, demandOpts);

  const diagnostics: readonly UiDiagnostic[] = enableUivmPasses
    ? collectUivmDiagnostics(parsed, demandAnalysis, {
        ...(options.knownViews ? { knownViews: options.knownViews } : {}),
      })
    : [];

  // Map component name -> first bound viewName for DEV attribution `definitionId`
  const viewByComponent = new Map<string, string>();
  for (const d of demandAnalysis.demands) {
    const parts = d.consumerId.split(":");
    const compName = parts[parts.length - 2];
    if (compName && !viewByComponent.has(compName)) {
      viewByComponent.set(compName, d.viewName);
    }
  }

  // 3. UIVM Pass 1: Auto Incremental Keyed List Lowering
  const listLowering = enableUivmPasses
    ? findIncrementalKeyedListLowerings(parsed, demandAnalysis)
    : { lowered: [], skipped: [] };
  const loweringByStart = new Map<number, KeyedListLoweringEdit>(
    listLowering.lowered.map((e) => [e.forNode.getStart(parsed.sourceFile), e]),
  );

  // 4. Collect Top-Level JSX & AOT `h.*` Replacements
  const ctx = createCompileContext({
    parsed,
    target,
    dev,
    scopeInfo,
    loweringByStart,
    viewByComponent,
  });

  interface TopReplacement {
    readonly start: number;
    readonly end: number;
    readonly span: SpanInfo;
    readonly replacement: string;
  }

  const replacements: TopReplacement[] = [];
  let hSubtreesHoisted = 0;

  // Find top-level JSX nodes (nested JSX inside expressions is compiled recursively)
  const visitTopLevelJsx = (node: ts.Node): void => {
    if (
      ts.isJsxElement(node) ||
      ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node)
    ) {
      const start = node.getStart(parsed.sourceFile);
      const end = node.getEnd();
      const span = parsed.nodeSpan(node);
      const lowered = loweringByStart.get(start);
      let replacement: string;
      if (lowered && ts.isJsxElement(node)) {
        replacement = compileRewrittenForSource(ctx, lowered.rewrittenForSource, node);
      } else {
        const ir = jsxNodeToIR(ctx, node);
        replacement = emitUiNode(ctx, ir, findEnclosingComponentName(node));
      }
      replacements.push({ start, end, span, replacement });
      return;
    }
    ts.forEachChild(node, visitTopLevelJsx);
  };

  visitTopLevelJsx(parsed.sourceFile);

  // UIVM Pass 2: AOT `h.*` static subtree hoisting (for `.ts` / `.js` or non-JSX subtrees)
  if (enableAotTemplates) {
    const hCalls = findHoistableHSubtrees(parsed, runtimeImport);
    for (const hCall of hCalls) {
      const start = hCall.call.getStart(parsed.sourceFile);
      const end = hCall.call.getEnd();
      // Reject overlapping intervals in BOTH directions (`<div>{h.span()}</div>` AND `h.div(() => <Child />)`)
      const overlaps = replacements.some((r) => start < r.end && end > r.start);
      if (overlaps) continue;
      const replacement = emitUiNode(ctx, hCall.ir, findEnclosingComponentName(hCall.call));
      replacements.push({
        start,
        end,
        span: hCall.ir.span,
        replacement,
      });
      hSubtreesHoisted++;
    }
  }

  // If nothing was transformed, return original code cleanly (with demands + diagnostics)
  if (replacements.length === 0) {
    const map = options.sourceMap
      ? buildSourceMapV3(
          options.filename,
          code,
          parsed.lineStarts.map((_, idx) => ({
            genLine: idx,
            genCol: 0,
            origLine: idx,
            origCol: 0,
          })),
          parsed.lineStarts.length,
        )
      : null;
    return {
      code,
      skipped: false,
      map,
      diagnostics,
      fieldDemands: demandAnalysis.demands,
      metadata: {
        templatesHoisted: 0,
        listsLowered: listLowering.lowered.length,
        listsSkipped: listLowering.skipped,
        hSubtreesHoisted: 0,
      },
    };
  }

  // 5. Build Header (collision-free runtime helper imports + solid imports + hoisted templates + helpers)
  const headerLines: string[] = [];

  const neededRuntime = [...ctx.runtimeHelpers]
    .filter((h) => !scopeInfo.importedFromRuntime.has(h))
    .sort()
    .map((h) => {
      const local = ctx.runtimeLocalNames.get(h) ?? h;
      return local === h ? h : `${h} as ${local}`;
    });
  if (neededRuntime.length > 0) {
    headerLines.push(`import { ${neededRuntime.join(", ")} } from ${JSON.stringify(runtimeImport)};`);
  }

  const neededSolid = [...ctx.solidHelpers]
    .filter((h) => !scopeInfo.importedFromSolid.has(h))
    .sort()
    .map((h) => {
      const local = ctx.solidLocalNames.get(h) ?? h;
      return local === h ? h : `${h} as ${local}`;
    });
  if (neededSolid.length > 0) {
    headerLines.push(`import { ${neededSolid.join(", ")} } from ${JSON.stringify(solidImport)};`);
  }

  if (ctx.needDevAttrHelper) {
    headerLines.push(buildDevAttrHelper(ctx.devAttrMapVar, ctx.devAttrFn));
  }
  for (const tpl of ctx.hoistedTemplates) {
    headerLines.push(tpl);
  }

  const header = headerLines.length > 0 ? headerLines.join("\n") + "\n" : "";

  // 6. Stitch final code & build exact VLQ v3 source map simultaneously (CRLF-safe)
  replacements.sort((a, b) => a.start - b.start);

  const mappingPoints: SourceMappingPoint[] = [];
  let genLine = 0;
  let genCol = 0;

  const advanceGenCursor = (text: string): void => {
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 13) {
        if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
          i++;
        }
        genLine++;
        genCol = 0;
      } else if (ch === 10) {
        genLine++;
        genCol = 0;
      } else {
        genCol++;
      }
    }
  };

  let output = header;
  advanceGenCursor(header);

  let origCursor = 0;
  for (const rep of replacements) {
    // Defensive guard against any overlapping replacement spans
    if (rep.start < origCursor) continue;
    if (rep.start > origCursor) {
      const unchanged = code.slice(origCursor, rep.start);
      if (options.sourceMap) {
        let localOffset = origCursor;
        const chunks = splitLinesPreservingEndings(unchanged);
        for (const chunk of chunks) {
          const lc = parsed.positionToLineCol(localOffset);
          mappingPoints.push({
            genLine,
            genCol,
            origLine: lc.line - 1,
            origCol: lc.column - 1,
          });
          advanceGenCursor(chunk);
          localOffset += chunk.length;
        }
      } else {
        advanceGenCursor(unchanged);
      }
      output += unchanged;
    }

    // Map replacement start back to original AST node start
    if (options.sourceMap) {
      mappingPoints.push({
        genLine,
        genCol,
        origLine: rep.span.line - 1,
        origCol: rep.span.column - 1,
      });
    }
    output += rep.replacement;
    advanceGenCursor(rep.replacement);
    origCursor = rep.end;
  }

  if (origCursor < code.length) {
    const tail = code.slice(origCursor);
    if (options.sourceMap) {
      let localOffset = origCursor;
      const chunks = splitLinesPreservingEndings(tail);
      for (const chunk of chunks) {
        const lc = parsed.positionToLineCol(localOffset);
        mappingPoints.push({
          genLine,
          genCol,
          origLine: lc.line - 1,
          origCol: lc.column - 1,
        });
        advanceGenCursor(chunk);
        localOffset += chunk.length;
      }
    }
    output += tail;
  }

  const map = options.sourceMap
    ? buildSourceMapV3(options.filename, code, mappingPoints, genLine + 1)
    : null;

  return {
    code: output,
    skipped: false,
    map,
    diagnostics,
    fieldDemands: demandAnalysis.demands,
    metadata: {
      templatesHoisted: ctx.hoistedTemplates.length,
      listsLowered: listLowering.lowered.length,
      listsSkipped: listLowering.skipped,
      hSubtreesHoisted,
    },
  };
}
