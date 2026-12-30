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
  readonly viewNameMap?: Readonly<Record<string, string>>;
  readonly surfaceViewMap?: Readonly<Record<string, Readonly<Record<string, string>>>>;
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

function cleanJsxText(raw: string): string {
  if (!raw.includes("\n") && !raw.includes("\r")) {
    return raw;
  }
  const lines = raw.split(/\r\n|\n|\r/);
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.replace(/\t/g, " ");
    if (i !== 0) line = line.replace(/^ +/, "");
    if (i !== lines.length - 1) line = line.replace(/ +$/, "");
    if (line.length > 0) {
      if (out.length > 0) out += " ";
      out += line;
    }
  }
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
      if (ts.isPropertyAssignment(p)) return isReactiveExpression(p.initializer);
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
// Compilation Context
// ============================================================================

interface CompileContext {
  readonly parsed: ParsedSource;
  readonly target: CompileTarget;
  readonly dev: boolean;
  readonly runtimeHelpers: Set<string>;
  readonly solidHelpers: Set<string>;
  readonly hoistedTemplates: string[];
  readonly loweringByStart: ReadonlyMap<number, KeyedListLoweringEdit>;
  readonly viewByComponent: ReadonlyMap<string, string>;
  needHydrateStripHelper: boolean;
  needDevAttrHelper: boolean;
  templateCounter: number;
  styleVarCounter: number;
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
  if (subCtx.needHydrateStripHelper) ctx.needHydrateStripHelper = true;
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
        props.push({
          name: "...",
          expression: compileNestedExpressionCode(ctx, attr.expression),
          reactive: true,
          isSpread: true,
          span: aSpan,
        });
      } else {
        const name = ctx.parsed.nodeText(attr.name);
        if (!attr.initializer) {
          props.push({ name, expression: "true", reactive: false, span: aSpan });
        } else if (ts.isStringLiteral(attr.initializer)) {
          props.push({
            name,
            expression: JSON.stringify(attr.initializer.text),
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
    if (CONTROL_FLOW_TAGS.has(tagName)) {
      return {
        kind: "control-flow",
        control: tagName as ControlFlowKind,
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

    // Event handler `onClick={...}`, `onFocus={...}`
    if (
      rawName.length > 2 &&
      rawName.startsWith("on") &&
      rawName.charCodeAt(2) >= 65 &&
      rawName.charCodeAt(2) <= 90
    ) {
      const lower = rawName.slice(2).toLowerCase();
      const eventName = lower === "doubleclick" ? "dblclick" : lower;
      const delegated =
        DELEGATED_EVENTS.has(eventName) && !NON_BUBBLING_EVENTS.has(eventName);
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
          value: attr.initializer.text,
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
        attributes.push({ kind: "static-attr", name: "style", value: attr.initializer.text, span: aSpan });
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
          value: attr.initializer.text,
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
        value: attr.initializer.text,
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
      const text = cleanJsxText(ch.getText(ctx.parsed.sourceFile));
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
        ? (ctx.runtimeHelpers.add("_$ssr"), `_$ssr([${JSON.stringify(escapeHtmlText(node.value))}])`)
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

  const flushEntries = () => {
    if (currentEntries.length > 0) {
      segments.push(`{ ${currentEntries.join(", ")} }`);
      currentEntries = [];
    }
  };

  for (const p of props) {
    if (p.isSpread) {
      flushEntries();
      segments.push(p.expression);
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
  if (segments.length === 1) return segments[0]!;
  ctx.solidHelpers.add("merge");
  return `merge(${segments.join(", ")})`;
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
  ctx.solidHelpers.add("createComponent");
  const propsCode = buildPropsObjectCode(ctx, node.props, node.children, enclosingComponent, true);
  if (ctx.dev) {
    const loc = `${ctx.parsed.filename}:${node.span.line}:${node.span.column}`;
    return `createComponent(${node.callee}, ${propsCode}, ${JSON.stringify(node.callee)}, ${JSON.stringify(loc)})`;
  }
  return `createComponent(${node.callee}, ${propsCode})`;
}

function emitControlFlow(
  ctx: CompileContext,
  node: ControlFlowIR,
  enclosingComponent?: string,
): string {
  // Fragment `<>...</>`
  if (node.control === "Fragment") {
    if (ctx.target === "ssr") {
      ctx.runtimeHelpers.add("_$ssr");
      if (node.children.length === 0) return `_$ssr([""])`;
      const chunks: string[] = [""];
      const vals: string[] = [];
      for (const ch of node.children) {
        if (ch.kind === "text") {
          chunks[chunks.length - 1] += escapeHtmlText(ch.value);
        } else if (ch.kind === "expression") {
          ctx.runtimeHelpers.add("_$escape");
          vals.push(`((_v$) => typeof _v$ === "string" ? _$escape(_v$) : _v$)(${ch.code})`);
          chunks.push("");
        } else {
          vals.push(emitUiNode(ctx, ch, enclosingComponent));
          chunks.push("");
        }
      }
      if (vals.length === 0) return `_$ssr([${JSON.stringify(chunks[0])}])`;
      return `_$ssr([${chunks.map((c) => JSON.stringify(c)).join(", ")}], ${vals.join(", ")})`;
    }

    // DOM / hydrate fragment
    if (node.children.length === 0) return `[]`;
    if (node.children.length === 1) {
      return emitUiNode(ctx, node.children[0]!, enclosingComponent);
    }
    const items = node.children.map((ch) => {
      if (ch.kind === "expression" && ch.reactive) {
        return `() => ${ch.code}`;
      }
      return emitUiNode(ctx, ch, enclosingComponent);
    });
    return `[${items.join(", ")}]`;
  }

  // Portal in SSR emits empty HTML chunk (portals are client-only)
  if (node.control === "Portal" && ctx.target === "ssr") {
    ctx.runtimeHelpers.add("_$ssr");
    return `_$ssr([""])`;
  }

  // For, Show, Switch, Match, Portal, Loading, Errored -> Solid 2 createComponent
  ctx.solidHelpers.add("createComponent");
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
    return `createComponent(${node.control}, ${propsCode}, ${JSON.stringify(node.control)}, ${JSON.stringify(loc)})`;
  }
  return `createComponent(${node.control}, ${propsCode})`;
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
  root: TemplateElementIR,
  enclosingComponent?: string,
): string {
  ctx.runtimeHelpers.add("_$template");
  if (ctx.target === "hydrate") {
    ctx.runtimeHelpers.add("_$hydrateAdopt");
  }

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

    // Check if class/style have both static and dynamic values (merge cleanly)
    const dynamicClasses = el.attributes.filter(
      (a): a is Extract<TemplateAttributeIR, { kind: "class" }> => a.kind === "class",
    );
    const staticClasses = el.attributes.filter(
      (a): a is Extract<TemplateAttributeIR, { kind: "static-attr" }> =>
        a.kind === "static-attr" && a.name === "class",
    );
    const mergeClassDynamically = dynamicClasses.length > 0 && staticClasses.length > 0;

    let openTag = `<${el.tag}`;
    for (const attr of el.attributes) {
      if (attr.kind === "static-attr") {
        if (attr.name === "class" && mergeClassDynamically) continue;
        if (typeof attr.value === "boolean") {
          if (attr.value) openTag += ` ${attr.name}`;
        } else {
          openTag += ` ${attr.name}="${escapeHtmlAttr(attr.value)}"`;
        }
        continue;
      }

      const slotIdx = ensureElSlot();
      const targetExpr = isRoot && slotIdx === 0 ? `_el$` : `_n$[${slotIdx}]`;

      if (attr.kind === "dynamic-attr") {
        ctx.runtimeHelpers.add("_$setAttr");
        if (attr.reactive) {
          ctx.solidHelpers.add("createEffect");
          statements.push({
            code: `createEffect(() => (${attr.expression}), (_v$) => _$setAttr(${targetExpr}, ${JSON.stringify(attr.name)}, _v$));`,
          });
        } else {
          statements.push({
            code: `_$setAttr(${targetExpr}, ${JSON.stringify(attr.name)}, ${attr.expression});`,
          });
        }
      } else if (attr.kind === "prop") {
        ctx.runtimeHelpers.add("_$setProp");
        if (attr.reactive) {
          ctx.solidHelpers.add("createEffect");
          statements.push({
            code: `createEffect(() => (${attr.expression}), (_v$) => _$setProp(${targetExpr}, ${JSON.stringify(attr.name)}, _v$));`,
          });
        } else {
          statements.push({
            code: `_$setProp(${targetExpr}, ${JSON.stringify(attr.name)}, ${attr.expression});`,
          });
        }
      } else if (attr.kind === "class") {
        ctx.runtimeHelpers.add("_$setClass");
        const classExpr = mergeClassDynamically
          ? `[${staticClasses.map((s) => JSON.stringify(s.value)).join(", ")}, ${attr.expression}]`
          : attr.expression;
        if (attr.reactive) {
          ctx.solidHelpers.add("createEffect");
          statements.push({
            code: `createEffect(() => (${classExpr}), (_v$) => _$setClass(${targetExpr}, _v$));`,
          });
        } else {
          statements.push({
            code: `_$setClass(${targetExpr}, ${classExpr});`,
          });
        }
      } else if (attr.kind === "style") {
        ctx.runtimeHelpers.add("_$setStyle");
        if (attr.reactive) {
          ctx.solidHelpers.add("createEffect");
          const sv = `_s$${ctx.styleVarCounter++}`;
          statements.push({
            code: `let ${sv}; createEffect(() => (${attr.expression}), (_v$) => { ${sv} = _$setStyle(${targetExpr}, _v$, ${sv}); });`,
          });
        } else {
          statements.push({
            code: `_$setStyle(${targetExpr}, ${attr.expression});`,
          });
        }
      } else if (attr.kind === "event") {
        if (attr.delegated) {
          ctx.runtimeHelpers.add("_$delegateEvent");
          statements.push({
            code: `_$delegateEvent(${targetExpr}, ${JSON.stringify(attr.eventName)}, ${attr.expression});`,
          });
        } else {
          // Non-bubbling (`focus`/`blur`/etc.) or custom (`on:foo`) event -> direct addEventListener + onCleanup
          ctx.solidHelpers.add("onCleanup");
          const hVar = `_ev$${ctx.styleVarCounter++}`;
          statements.push({
            code: `{ const ${hVar} = ${attr.expression}; if (typeof ${hVar} === "function") { ${targetExpr}.addEventListener(${JSON.stringify(attr.eventName)}, ${hVar}); onCleanup(() => ${targetExpr}.removeEventListener(${JSON.stringify(attr.eventName)}, ${hVar})); } }`,
          });
        }
      } else if (attr.kind === "ref") {
        const rVar = `_r$${ctx.styleVarCounter++}`;
        const rcVar = `_rc$${ctx.styleVarCounter++}`;
        ctx.solidHelpers.add("onCleanup");
        statements.push({
          code: `{ const ${rVar} = ${attr.expression}; if (typeof ${rVar} === "function") { const ${rcVar} = ${rVar}(${targetExpr}); if (typeof ${rcVar} === "function") onCleanup(${rcVar}); } }`,
        });
      } else if (attr.kind === "spread") {
        ctx.runtimeHelpers.add("_$spread");
        if (attr.reactive) {
          statements.push({
            code: `_$spread(${targetExpr}, () => (${attr.expression}));`,
          });
        } else {
          statements.push({
            code: `_$spread(${targetExpr}, ${attr.expression});`,
          });
        }
      }
    }

    if (el.isVoid) {
      return { html: `${openTag}>`, walkNode };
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
        const parentTarget = isRoot && parentSlot === 0 ? `_el$` : `_n$[${parentSlot}]`;

        // Single pure-text reactive child fast path? Only when expression is a proven template literal
        const isOnlyChild = el.children.length === 1;
        const isGuaranteedText =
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
          ctx.runtimeHelpers.add("_$setText");
          ctx.solidHelpers.add("createEffect");
          statements.push({
            code: `createEffect(() => (${ch.code}), (_v$) => _$setText(_n$[${textSlot}], _v$));`,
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
          ctx.runtimeHelpers.add("_$insert");
          const anchorExpr = `_n$[${anchorSlot}]`;
          if (ch.kind === "expression") {
            if (ch.reactive) {
              statements.push({
                code: `_$insert(${parentTarget}, () => { const _r$ = (${ch.code}); return typeof _r$ === "function" ? _r$() : _r$; }, ${anchorExpr});`,
              });
            } else {
              const cVar = `_c$${ctx.styleVarCounter++}`;
              statements.push({
                code: `{ const ${cVar} = (${ch.code}); if (typeof ${cVar} === "function") _$insert(${parentTarget}, () => ${cVar}(), ${anchorExpr}); else _$insert(${parentTarget}, ${cVar}, ${anchorExpr}); }`,
              });
            }
          } else {
            const subCode = emitUiNode(ctx, ch, enclosingComponent);
            const cVar = `_c$${ctx.styleVarCounter++}`;
            statements.push({
              code: `{ const ${cVar} = ${subCode}; _$insert(${parentTarget}, () => (typeof ${cVar} === "function" ? ${cVar}() : ${cVar}), ${anchorExpr}); }`,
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

  // Hoist `<template>` factory
  const tplName = `_tmpl$${++ctx.templateCounter}`;
  const tplOpts: Record<string, unknown> = {};
  if (root.namespace === "svg") tplOpts.svg = true;
  if (root.tableWrapper) tplOpts.wrapper = root.tableWrapper;
  const tplOptsCode = Object.keys(tplOpts).length > 0 ? `, ${JSON.stringify(tplOpts)}` : "";
  ctx.hoistedTemplates.push(
    `const ${tplName} = /*#__PURE__*/ _$template(${JSON.stringify(html)}${tplOptsCode});`,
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
    devStampStmt = `_$devAttr(_el$, ${JSON.stringify(meta)});`;
  }

  // Pure static element with no bindings & no dev stamp
  if (statements.length === 0 && !devStampStmt) {
    if (ctx.target === "hydrate") {
      return `(_$hydrateAdopt(${JSON.stringify(root.tag)}${enclosingComponent ? `, ${JSON.stringify(enclosingComponent)}` : ""}) ?? ${tplName}())`;
    }
    return `${tplName}()`;
  }

  const lines: string[] = [];
  if (ctx.target === "hydrate") {
    const adoptArgs = enclosingComponent
      ? `${JSON.stringify(root.tag)}, ${JSON.stringify(enclosingComponent)}`
      : JSON.stringify(root.tag);
    if (hasDynamicChildAnchor) {
      ctx.needHydrateStripHelper = true;
      lines.push(`const _ad$ = _$hydrateAdopt(${adoptArgs});`);
      lines.push(`const _el$ = _ad$ ? _$prepareHydrate(_ad$) : ${tplName}();`);
    } else {
      lines.push(`const _el$ = _$hydrateAdopt(${adoptArgs}) ?? ${tplName}();`);
    }
  } else {
    lines.push(`const _el$ = ${tplName}();`);
  }

  if (walkOps.length > 0) {
    ctx.runtimeHelpers.add("_$walk");
    lines.push(`const _n$ = _$walk(_el$, [${walkOps.join(", ")}], ${nextSlot});`);
  }

  for (const s of statements) {
    lines.push(s.code);
  }
  if (devStampStmt) {
    lines.push(devStampStmt);
  }
  lines.push(`return _el$;`);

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
  root: TemplateElementIR,
  enclosingComponent?: string,
): string {
  ctx.runtimeHelpers.add("_$ssr");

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
    const mergeClass = dynamicClasses.length > 0 && staticClasses.length > 0;

    for (const attr of el.attributes) {
      if (attr.kind === "event" || attr.kind === "ref") {
        // Events and refs do not render in SSR HTML
        continue;
      }

      if (attr.kind === "static-attr") {
        if (attr.name === "class" && mergeClass) continue;
        if (typeof attr.value === "boolean") {
          if (attr.value) pushStatic(` ${attr.name}`);
        } else {
          pushStatic(` ${attr.name}="${escapeHtmlAttr(attr.value)}"`);
        }
        continue;
      }

      if (attr.kind === "dynamic-attr") {
        ctx.runtimeHelpers.add("_$escapeAttr");
        const isBool = BOOLEAN_HTML_ATTRS.has(attr.name.toLowerCase());
        const isAriaOrData = attr.name.startsWith("aria-") || attr.name.startsWith("data-");
        if (isBool && !isAriaOrData) {
          pushDynamic(`(${attr.expression} ? ${JSON.stringify(` ${attr.name}`)} : "")`);
        } else {
          pushDynamic(
            `((_v$) => _v$ == null || _v$ === false ? "" : _v$ === true ? ${JSON.stringify(isAriaOrData ? ` ${attr.name}="true"` : ` ${attr.name}`)} : ${JSON.stringify(` ${attr.name}="`)} + _$escapeAttr(String(_v$)) + '"')(${attr.expression})`,
          );
        }
        continue;
      }

      if (attr.kind === "prop") {
        ctx.runtimeHelpers.add("_$escapeAttr");
        const htmlAttr = attr.name === "readOnly" ? "readonly" : attr.name.toLowerCase();
        if (attr.name === "value") {
          pushDynamic(
            `((_v$) => _v$ == null ? "" : ' value="' + _$escapeAttr(String(_v$)) + '"')(${attr.expression})`,
          );
        } else if (attr.name !== "indeterminate") {
          pushDynamic(`(${attr.expression} ? ${JSON.stringify(` ${htmlAttr}`)} : "")`);
        }
        continue;
      }

      if (attr.kind === "class") {
        ctx.runtimeHelpers.add("_$escapeAttr");
        const expr = mergeClass
          ? `[${staticClasses.map((s) => JSON.stringify(s.value)).join(", ")}, ${attr.expression}]`
          : attr.expression;
        pushDynamic(
          `((_v$) => { const _c$ = typeof _v$ === "string" ? _v$ : Array.isArray(_v$) ? _v$.flatMap((x) => typeof x === "string" ? [x] : x && typeof x === "object" ? Object.entries(x).filter(([, on]) => on).map(([k]) => k) : []).join(" ") : _v$ && typeof _v$ === "object" ? Object.entries(_v$).filter(([, on]) => on).map(([k]) => k).join(" ") : ""; return _c$ ? ' class="' + _$escapeAttr(_c$) + '"' : ""; })(${expr})`,
        );
        continue;
      }

      if (attr.kind === "style") {
        ctx.runtimeHelpers.add("_$escapeAttr");
        pushDynamic(
          `((_v$) => { if (!_v$) return ""; const _s$ = typeof _v$ === "string" ? _v$ : Object.entries(_v$).filter(([, val]) => val != null).map(([k, val]) => (k.startsWith("--") ? k : k.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase()) + ":" + String(val)).join(";"); return _s$ ? ' style="' + _$escapeAttr(_s$) + '"' : ""; })(${attr.expression})`,
        );
        continue;
      }

      if (attr.kind === "spread") {
        ctx.runtimeHelpers.add("_$escapeAttr");
        pushDynamic(
          `((_p$) => { if (!_p$ || typeof _p$ !== "object") return ""; let _out$ = ""; for (const [_k$, _v$] of Object.entries(_p$)) { if (_v$ == null || _v$ === false || _k$ === "children" || _k$ === "ref" || (_k$.startsWith("on") && _k$.length > 2 && _k$.charCodeAt(2) >= 65 && _k$.charCodeAt(2) <= 90)) continue; const _an$ = _k$ === "className" ? "class" : _k$ === "htmlFor" ? "for" : _k$; _out$ += _v$ === true ? " " + _an$ : " " + _an$ + '="' + _$escapeAttr(String(_v$)) + '"'; } return _out$; })(${attr.expression})`,
        );
      }
    }

    pushStatic(">");
    if (el.isVoid) return;

    for (let i = 0; i < el.children.length; i++) {
      const ch = el.children[i]!;
      if (ch.kind === "text") {
        pushStatic(escapeHtmlText(ch.value));
      } else if (ch.kind === "element") {
        serializeSsrElement(ch);
      } else if (ch.kind === "expression") {
        ctx.runtimeHelpers.add("_$escape");
        const isOnlyGuaranteedText =
          el.children.length === 1 && ch.reactive && isGuaranteedTextCode(ch.code);
        if (isOnlyGuaranteedText) {
          pushDynamic(`_$escape(String(${ch.code} ?? ""))`);
        } else {
          // Hydration comment anchors around dynamic expression slots
          pushStatic("<!--$-->");
          pushDynamic(`((_v$) => typeof _v$ === "string" ? _$escape(_v$) : _v$)(${ch.code})`);
          pushStatic("<!--/-->");
        }
      } else {
        // Control flow or component inside element
        pushStatic("<!--$-->");
        pushDynamic(emitUiNode(ctx, ch, enclosingComponent));
        pushStatic("<!--/-->");
      }
    }

    pushStatic(`</${el.tag}>`);
  };

  serializeSsrElement(root);

  if (vals.length === 0) {
    return `_$ssr([${JSON.stringify(chunks[0])}])`;
  }
  return `_$ssr([${chunks.map((c) => JSON.stringify(c)).join(", ")}], ${vals.join(", ")})`;
}

// ============================================================================
// Main Module Compiler (`compileSolidModule`)
// ============================================================================

const HYDRATE_PREPARE_HELPER = `function _$prepareHydrate(root) { const walk = (p) => { for (let n = p.firstChild; n; ) { if (n.nodeType === 8 && n.data === "$") { const start = n; n = n.nextSibling; p.removeChild(start); while (n && !(n.nodeType === 8 && n.data === "/")) { const next = n.nextSibling; p.removeChild(n); n = next; } if (n) n = n.nextSibling; } else { if (n.nodeType === 1) walk(n); n = n.nextSibling; } } }; walk(root); return root; }`;

const DEV_ATTR_HELPER = `const _$devAttrMap = (globalThis.__UIVM_DEV_ATTRIBUTION__ ??= new WeakMap()); function _$devAttr(el, meta) { if (el && typeof el === "object") _$devAttrMap.set(el, meta); }`;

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

  // 2. UIVM Field-Demand Extraction & Compile-Time Diagnostics (`UIVM401`–`UIVM403`)
  const demandOpts: ExtractFieldDemandsOptions = {
    parser,
    ...(options.viewNameMap ? { viewNameMap: options.viewNameMap } : {}),
    ...(options.surfaceViewMap ? { surfaceViewMap: options.surfaceViewMap } : {}),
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
  const ctx: CompileContext = {
    parsed,
    target,
    dev,
    runtimeHelpers: new Set<string>(),
    solidHelpers: new Set<string>(),
    hoistedTemplates: [],
    loweringByStart,
    viewByComponent,
    needHydrateStripHelper: false,
    needDevAttrHelper: false,
    templateCounter: 0,
    styleVarCounter: 0,
  };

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
    const hCalls = findHoistableHSubtrees(parsed);
    for (const hCall of hCalls) {
      const start = hCall.call.getStart(parsed.sourceFile);
      const end = hCall.call.getEnd();
      // Skip if inside an already-replaced JSX span
      const overlaps = replacements.some((r) => start >= r.start && end <= r.end);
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

  // 5. Build Header (runtime helper imports + solid imports + hoisted templates + helpers)
  const headerLines: string[] = [];

  // Avoid colliding with existing named imports from the same specifier
  const existingSolidImports = new Set<string>();
  const existingRuntimeImports = new Set<string>();
  for (const stmt of parsed.sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      const spec = stmt.moduleSpecifier.text;
      const targetSet =
        spec === solidImport
          ? existingSolidImports
          : spec === runtimeImport
            ? existingRuntimeImports
            : undefined;
      if (targetSet) {
        for (const el of stmt.importClause.namedBindings.elements) {
          targetSet.add(el.name.text);
        }
      }
    }
  }

  const neededRuntime = [...ctx.runtimeHelpers]
    .filter((h) => !existingRuntimeImports.has(h))
    .sort();
  if (neededRuntime.length > 0) {
    headerLines.push(`import { ${neededRuntime.join(", ")} } from ${JSON.stringify(runtimeImport)};`);
  }

  const neededSolid = [...ctx.solidHelpers]
    .filter((h) => !existingSolidImports.has(h))
    .sort();
  if (neededSolid.length > 0) {
    headerLines.push(`import { ${neededSolid.join(", ")} } from ${JSON.stringify(solidImport)};`);
  }

  if (ctx.needHydrateStripHelper) {
    headerLines.push(HYDRATE_PREPARE_HELPER);
  }
  if (ctx.needDevAttrHelper) {
    headerLines.push(DEV_ATTR_HELPER);
  }
  for (const tpl of ctx.hoistedTemplates) {
    headerLines.push(tpl);
  }

  // Find insertion point right after leading import declarations (or start of file)
  // Actually: placing generated imports at top of file guarantees valid ESM even if user imports follow!
  const header = headerLines.length > 0 ? headerLines.join("\n") + "\n" : "";

  // 6. Stitch final code & build exact VLQ v3 source map simultaneously
  replacements.sort((a, b) => a.start - b.start);

  const mappingPoints: SourceMappingPoint[] = [];
  let genLine = 0;
  let genCol = 0;

  const advanceGenCursor = (text: string): void => {
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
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
    if (rep.start > origCursor) {
      const unchanged = code.slice(origCursor, rep.start);
      // Record line-by-line mappings for untouched code slice
      if (options.sourceMap) {
        let localOffset = origCursor;
        const lines = unchanged.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const lc = parsed.positionToLineCol(localOffset);
          mappingPoints.push({
            genLine,
            genCol,
            origLine: lc.line - 1,
            origCol: lc.column - 1,
          });
          const chunk = i < lines.length - 1 ? lines[i]! + "\n" : lines[i]!;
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
      const lines = tail.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const lc = parsed.positionToLineCol(localOffset);
        mappingPoints.push({
          genLine,
          genCol,
          origLine: lc.line - 1,
          origCol: lc.column - 1,
        });
        const chunk = i < lines.length - 1 ? lines[i]! + "\n" : lines[i]!;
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
