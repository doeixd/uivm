/**
 * UIVM-aware static field-demand extractor (`@doeixd/uivm/solid-compiler`).
 *
 * Traces UI bindings from `useView(V)`, `useSurface(S)`, `bridge.useView(V)`,
 * `client.mount(V)`, `defineSurface(...)`, and `defineComponent(...)` through:
 *   - `list.row(id)` -> `cell.value()?.col`
 *   - `list.rows()` / `list.values()` / `list.entries()` -> `<For>{(row) => row.col}</For>`, `.map()`, `for..of`, `h.for(...)`
 *   - `list.value()?.col` / `<Show when={list.value()}>{(r) => r().col}</Show>`
 *   - object destructuring (`const { title, status: st } = row`) & local aliases
 *   - `include()` count-only reads (`row.comments.length` / `row.comments.count()` -> `columns: "count-only"`)
 *   - `include()` child field reads (`row.comments.map(c => c.body)` / `<For each={row.comments}>`)
 *   - sound conservative `"*"` widening with exact `sourceSpan` and `wideningReason` on
 *     object/JSX spreads (`{ ...row }`, `<Card {...row} />`), rest destructuring (`{ ...rest }`),
 *     dynamic indexing (`row[k]`), or passing `row` directly to an opaque function.
 *
 * Emits `FieldDemand[]` directly compatible with `optimizeApplication({ graph, externalDemands })`.
 */
import ts from "typescript";
import type {
  FieldDemand,
  FieldDemandConsumerKind,
  FieldDemandInclude,
  SourceSpan,
} from "@doeixd/uivm-planner/compiler";
import type { UivmBindingIR } from "./ir.js";
import { defaultParserAdapter, type ParsedSource, type ParserAdapter, type SpanInfo } from "./parser.js";

// ============================================================================
// Public Options & Analysis Types
// ============================================================================

export interface ExtractFieldDemandsOptions {
  readonly parser?: ParserAdapter;
  /** Maps identifier names (e.g. `IssuesView`) to canonical view string names (e.g. `"issues"`). */
  readonly viewNameMap?: Readonly<Record<string, string>>;
  /** Maps surface identifier names (e.g. `IssuesSurface`) to `{ alias -> viewName }`. */
  readonly surfaceViewMap?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface ModuleDemandAnalysis {
  readonly demands: readonly FieldDemand[];
  readonly bindings: readonly UivmBindingIR[];
  readonly viewHandleNames: ReadonlyMap<string, string>;
  readonly rowReads: readonly RowFieldReadSite[];
  readonly viewCallSites: readonly ViewReactiveReadSite[];
}

export interface RowFieldReadSite {
  readonly viewName: string;
  readonly field: string;
  readonly span: SpanInfo;
}

export interface ViewReactiveReadSite {
  readonly variableName: string;
  readonly viewName: string;
  readonly method: string;
  readonly node: ts.CallExpression;
  readonly span: SpanInfo;
}

// ============================================================================
// Internal Tracking State
// ============================================================================

type TrackedVarKind =
  | "viewHandle"
  | "surfaceHandle"
  | "rowArray"
  | "rowCell"
  | "rowItem"
  | "rowAccessor"
  | "includeArray"
  | "includeItem";

interface TrackedVar {
  readonly name: string;
  readonly kind: TrackedVarKind;
  readonly viewName: string;
  readonly surfaceName?: string;
  readonly surfaceViews?: Readonly<Record<string, string>>;
  readonly includeField?: string;
  readonly consumerKey: string;
  readonly consumerKind: FieldDemandConsumerKind;
  readonly scopeStart: number;
  readonly scopeEnd: number;
}

interface IncludeAccumulator {
  columns: Set<string> | "*" | "count-only";
  hasCountOnly: boolean;
  hasBodyRead: boolean;
}

interface ConsumerDemandAccumulator {
  readonly consumerId: string;
  readonly consumerKind: FieldDemandConsumerKind;
  readonly viewName: string;
  readonly columns: Set<string>;
  readonly includes: Map<string, IncludeAccumulator>;
  readonly reasons: Set<string>;
  widened: boolean;
  wideningReason?: string;
  wideningSpan?: SourceSpan;
  firstSpan: SourceSpan;
}

const ARRAY_ITERATION_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "find",
  "findIndex",
  "some",
  "every",
  "flatMap",
]);

const SAFE_OBJECT_PROPS = new Set([
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

const VIEW_LIST_METHODS = new Set([
  "rows",
  "values",
  "entries",
  "successKeys",
  "keys",
]);

const VIEW_SINGLE_METHODS = new Set([
  "value",
]);

const SAFE_VALUE_CHECK_CALLS = new Set([
  "Boolean",
]);

// ============================================================================
// AST Helper Utilities
// ============================================================================

function unwrapParensAndAssertions(expr: ts.Expression): ts.Expression {
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur) || ts.isNonNullExpression(cur) || ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

function getStringLiteralValue(node: ts.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function getPropertyKeyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return getStringLiteralValue(name.expression);
  }
  return undefined;
}

function extractCalleeName(expr: ts.Expression): { readonly obj?: string; readonly name: string } | undefined {
  const clean = unwrapParensAndAssertions(expr);
  if (ts.isIdentifier(clean)) {
    return { name: clean.text };
  }
  if (ts.isPropertyAccessExpression(clean)) {
    const base = unwrapParensAndAssertions(clean.expression);
    const obj = ts.isIdentifier(base) ? base.text : undefined;
    return { ...(obj ? { obj } : {}), name: clean.name.text };
  }
  return undefined;
}

function findEnclosingScope(node: ts.Node): ts.Node {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isBlock(cur) ||
      ts.isSourceFile(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isFunctionDeclaration(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isForStatement(cur)
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return node.getSourceFile();
}

function findEnclosingComponentName(node: ts.Node): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && cur.initializer) {
      const init = unwrapParensAndAssertions(cur.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        return cur.name.text;
      }
      if (ts.isCallExpression(init)) {
        const callee = extractCalleeName(init.expression);
        if (callee && (callee.name === "defineSurface" || callee.name === "defineComponent")) {
          return cur.name.text;
        }
      }
    }
    cur = cur.parent;
  }
  return "module";
}

function isTruthinessOrNullCheck(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) {
    return true;
  }
  if (ts.isIfStatement(parent) && parent.expression === node) return true;
  if (ts.isConditionalExpression(parent) && parent.condition === node) return true;
  if (ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    ) {
      return parent.left === node;
    }
    if (
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken
    ) {
      const other = parent.left === node ? parent.right : parent.left;
      const cleanOther = unwrapParensAndAssertions(other);
      if (
        cleanOther.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(cleanOther) && cleanOther.text === "undefined")
      ) {
        return true;
      }
    }
  }
  if (ts.isCallExpression(parent)) {
    const callee = extractCalleeName(parent.expression);
    if (callee && !callee.obj && SAFE_VALUE_CHECK_CALLS.has(callee.name)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Local Declaration Discovery (views & surfaces in current file / project)
// ============================================================================

export function discoverSymbolMapsInFile(
  parsed: ParsedSource,
): {
  readonly viewNames: Record<string, string>;
  readonly surfaceViews: Record<string, Record<string, string>>;
} {
  const viewNames: Record<string, string> = {};
  const surfaceViews: Record<string, Record<string, string>> = {};

  const resolveViewExpr = (expr: ts.Expression): string | undefined => {
    const clean = unwrapParensAndAssertions(expr);
    const lit = getStringLiteralValue(clean);
    if (lit) return lit;
    if (ts.isIdentifier(clean)) {
      return viewNames[clean.text] ?? clean.text;
    }
    if (ts.isPropertyAccessExpression(clean)) {
      return clean.name.text;
    }
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const varName = node.name.text;
      const init = unwrapParensAndAssertions(node.initializer);
      if (ts.isCallExpression(init)) {
        const callee = extractCalleeName(init.expression);
        if (callee) {
          // view("issues", ...) / derivedView("...", ...) / derivedValue("...", ...)
          if (
            callee.name === "view" ||
            callee.name === "derivedView" ||
            callee.name === "derivedValue"
          ) {
            const first = init.arguments[0];
            const strName = getStringLiteralValue(first);
            if (strName) {
              viewNames[varName] = strName;
            } else if (first && ts.isObjectLiteralExpression(first)) {
              for (const prop of first.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  getPropertyKeyName(prop.name) === "name"
                ) {
                  const n = getStringLiteralValue(prop.initializer);
                  if (n) viewNames[varName] = n;
                }
              }
            }
          }
          // defineView({ name: "issues", ... })
          if (callee.name === "defineView" || callee.name === "defineDerivedView") {
            const first = init.arguments[0];
            if (first && ts.isObjectLiteralExpression(first)) {
              for (const prop of first.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  getPropertyKeyName(prop.name) === "name"
                ) {
                  const n = getStringLiteralValue(prop.initializer);
                  if (n) viewNames[varName] = n;
                }
              }
            }
          }
          // defineSurface({ views: { issues: IssuesView } }, ...)
          if (callee.name === "defineSurface") {
            const first = init.arguments[0];
            if (first && ts.isObjectLiteralExpression(first)) {
              for (const prop of first.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  getPropertyKeyName(prop.name) === "views" &&
                  ts.isObjectLiteralExpression(prop.initializer)
                ) {
                  const map: Record<string, string> = {};
                  for (const vp of prop.initializer.properties) {
                    if (ts.isPropertyAssignment(vp)) {
                      const alias = getPropertyKeyName(vp.name);
                      const vName = resolveViewExpr(vp.initializer);
                      if (alias && vName) map[alias] = vName;
                    } else if (ts.isShorthandPropertyAssignment(vp)) {
                      const alias = vp.name.text;
                      map[alias] = viewNames[alias] ?? alias;
                    }
                  }
                  surfaceViews[varName] = map;
                }
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(parsed.sourceFile);
  return { viewNames, surfaceViews };
}

// ============================================================================
// Core Module Field-Demand Extractor
// ============================================================================

export function extractModuleBindingsAndDemands(
  parsed: ParsedSource,
  options?: ExtractFieldDemandsOptions,
): ModuleDemandAnalysis {
  const localMaps = discoverSymbolMapsInFile(parsed);
  const viewNameMap: Record<string, string> = {
    ...localMaps.viewNames,
    ...(options?.viewNameMap ?? {}),
  };
  const surfaceViewMap: Record<string, Readonly<Record<string, string>>> = {
    ...localMaps.surfaceViews,
    ...(options?.surfaceViewMap ?? {}),
  };

  const isJsxFile =
    parsed.scriptKind === ts.ScriptKind.JSX || parsed.scriptKind === ts.ScriptKind.TSX;
  const defaultConsumerKind: FieldDemandConsumerKind = isJsxFile ? "jsx" : "component";

  const trackedVars: TrackedVar[] = [];
  const bindings: UivmBindingIR[] = [];
  const viewHandleNames = new Map<string, string>();
  const accumulators = new Map<string, ConsumerDemandAccumulator>();
  const rowReads: RowFieldReadSite[] = [];
  const viewCallSites: ViewReactiveReadSite[] = [];

  // Map local function/component declarations for simple same-file interprocedural tracing
  const localFunctions = new Map<string, ts.FunctionLikeDeclaration>();
  const collectLocalFns = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name) {
      localFunctions.set(n.name.text, n);
    } else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      localFunctions.set(n.name.text, n.initializer);
    }
    ts.forEachChild(n, collectLocalFns);
  };
  collectLocalFns(parsed.sourceFile);

  const resolveViewArg = (arg: ts.Expression | undefined): string | undefined => {
    if (!arg) return undefined;
    const clean = unwrapParensAndAssertions(arg);
    const lit = getStringLiteralValue(clean);
    if (lit) return lit;
    if (ts.isIdentifier(clean)) {
      return viewNameMap[clean.text] ?? clean.text;
    }
    if (ts.isPropertyAccessExpression(clean)) {
      const prop = clean.name.text;
      return viewNameMap[prop] ?? prop;
    }
    if (ts.isObjectLiteralExpression(clean)) {
      for (const p of clean.properties) {
        if (ts.isPropertyAssignment(p) && getPropertyKeyName(p.name) === "name") {
          return getStringLiteralValue(p.initializer);
        }
      }
    }
    return undefined;
  };

  const getOrCreateAcc = (
    consumerKey: string,
    consumerKind: FieldDemandConsumerKind,
    viewName: string,
    span: SourceSpan,
  ): ConsumerDemandAccumulator => {
    let acc = accumulators.get(consumerKey);
    if (!acc) {
      acc = {
        consumerId: consumerKey,
        consumerKind,
        viewName,
        columns: new Set<string>(),
        includes: new Map<string, IncludeAccumulator>(),
        reasons: new Set<string>(["render"]),
        widened: false,
        firstSpan: span,
      };
      accumulators.set(consumerKey, acc);
    }
    return acc;
  };

  const recordColumnRead = (
    tv: TrackedVar,
    col: string,
    span: SpanInfo,
  ): void => {
    if (SAFE_OBJECT_PROPS.has(col)) return;
    const acc = getOrCreateAcc(tv.consumerKey, tv.consumerKind, tv.viewName, span);
    if (tv.kind === "includeItem" && tv.includeField) {
      let inc = acc.includes.get(tv.includeField);
      if (!inc) {
        inc = { columns: new Set<string>(), hasCountOnly: false, hasBodyRead: true };
        acc.includes.set(tv.includeField, inc);
      } else {
        inc.hasBodyRead = true;
        if (inc.columns === "count-only") {
          inc.columns = new Set<string>();
        }
      }
      if (inc.columns !== "*" && inc.columns !== "count-only") {
        inc.columns.add(col);
      }
      return;
    }
    acc.columns.add(col);
    rowReads.push({ viewName: tv.viewName, field: col, span });
  };

  const recordIncludeCountOnly = (
    tv: TrackedVar,
    includeField: string,
    span: SourceSpan,
  ): void => {
    const acc = getOrCreateAcc(tv.consumerKey, tv.consumerKind, tv.viewName, span);
    acc.reasons.add("include-count-only");
    let inc = acc.includes.get(includeField);
    if (!inc) {
      inc = { columns: "count-only", hasCountOnly: true, hasBodyRead: false };
      acc.includes.set(includeField, inc);
    } else {
      inc.hasCountOnly = true;
    }
  };

  const recordIncludeColumnRead = (
    tv: TrackedVar,
    includeField: string,
    childCol: string | "*",
    span: SourceSpan,
  ): void => {
    const acc = getOrCreateAcc(tv.consumerKey, tv.consumerKind, tv.viewName, span);
    let inc = acc.includes.get(includeField);
    if (!inc) {
      inc = {
        columns: childCol === "*" ? "*" : new Set([childCol]),
        hasCountOnly: false,
        hasBodyRead: true,
      };
      acc.includes.set(includeField, inc);
      return;
    }
    inc.hasBodyRead = true;
    if (childCol === "*") {
      inc.columns = "*";
    } else if (inc.columns !== "*") {
      if (inc.columns === "count-only") {
        inc.columns = new Set([childCol]);
      } else {
        inc.columns.add(childCol);
      }
    }
  };

  const recordWidening = (
    tv: TrackedVar,
    reason: string,
    span: SourceSpan,
  ): void => {
    const acc = getOrCreateAcc(tv.consumerKey, tv.consumerKind, tv.viewName, span);
    if (tv.kind === "includeItem" || tv.kind === "includeArray") {
      if (tv.includeField) {
        recordIncludeColumnRead(tv, tv.includeField, "*", span);
        return;
      }
    }
    if (!acc.widened) {
      acc.widened = true;
      acc.wideningReason = reason;
      acc.wideningSpan = span;
    }
  };

  const addTrackedVar = (tv: TrackedVar): void => {
    trackedVars.push(tv);
    if (tv.kind === "viewHandle") {
      viewHandleNames.set(tv.name, tv.viewName);
    }
  };

  const lookupTrackedVar = (name: string, pos: number): TrackedVar | undefined => {
    // Pick innermost scope containing `pos`
    let best: TrackedVar | undefined;
    let bestSpanLen = Infinity;
    for (let i = trackedVars.length - 1; i >= 0; i--) {
      const tv = trackedVars[i]!;
      if (tv.name === name && pos >= tv.scopeStart && pos <= tv.scopeEnd) {
        const len = tv.scopeEnd - tv.scopeStart;
        if (len < bestSpanLen) {
          best = tv;
          bestSpanLen = len;
        }
      }
    }
    return best;
  };

  const makeConsumerKey = (
    kind: FieldDemandConsumerKind,
    componentName: string,
    viewName: string,
  ): string => `${kind}:${parsed.filename}:${componentName}:${viewName}`;

  /**
   * Resolves what kind of UIVM value an arbitrary expression produces.
   */
  const classifyExpr = (
    rawExpr: ts.Expression,
  ): { readonly kind: TrackedVarKind; readonly tv: TrackedVar; readonly includeField?: string } | undefined => {
    const expr = unwrapParensAndAssertions(rawExpr);
    const pos = expr.getStart(parsed.sourceFile);

    if (ts.isIdentifier(expr)) {
      const tv = lookupTrackedVar(expr.text, pos);
      if (tv) return { kind: tv.kind, tv, ...(tv.includeField ? { includeField: tv.includeField } : {}) };
      return undefined;
    }

    // Fallback chains: `cell.value() ?? defaultRow` or `row || fallback`
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (
        op === ts.SyntaxKind.QuestionQuestionToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        return classifyExpr(expr.left) ?? classifyExpr(expr.right);
      }
    }

    // `surface.views.issues` or `surface.issues` or `row.comments`
    if (ts.isPropertyAccessExpression(expr)) {
      const propName = expr.name.text;
      const base = unwrapParensAndAssertions(expr.expression);

      // `surface.views.issues`
      if (
        ts.isPropertyAccessExpression(base) &&
        base.name.text === "views"
      ) {
        const root = unwrapParensAndAssertions(base.expression);
        if (ts.isIdentifier(root)) {
          const surfaceTv = lookupTrackedVar(root.text, pos);
          if (surfaceTv && surfaceTv.kind === "surfaceHandle") {
            const vName = surfaceTv.surfaceViews?.[propName] ?? viewNameMap[propName] ?? propName;
            const span = parsed.nodeSpan(expr);
            const synthetic: TrackedVar = {
              name: `${root.text}.views.${propName}`,
              kind: "viewHandle",
              viewName: vName,
              consumerKey: makeConsumerKey(surfaceTv.consumerKind, findEnclosingComponentName(expr), vName),
              consumerKind: surfaceTv.consumerKind,
              scopeStart: surfaceTv.scopeStart,
              scopeEnd: surfaceTv.scopeEnd,
            };
            getOrCreateAcc(synthetic.consumerKey, synthetic.consumerKind, vName, span);
            return { kind: "viewHandle", tv: synthetic };
          }
        }
      }

      const baseClass = classifyExpr(base);
      if (baseClass) {
        if (baseClass.kind === "surfaceHandle") {
          const vName =
            baseClass.tv.surfaceViews?.[propName] ?? viewNameMap[propName] ?? propName;
          const synthetic: TrackedVar = {
            ...baseClass.tv,
            kind: "viewHandle",
            viewName: vName,
            consumerKey: makeConsumerKey(baseClass.tv.consumerKind, findEnclosingComponentName(expr), vName),
          };
          getOrCreateAcc(synthetic.consumerKey, synthetic.consumerKind, vName, parsed.nodeSpan(expr));
          return { kind: "viewHandle", tv: synthetic };
        }
        if (baseClass.kind === "rowCell" && propName === "value") {
          return { kind: "rowItem", tv: baseClass.tv };
        }
        if (baseClass.kind === "rowItem" && propName !== "length") {
          return {
            kind: "includeArray",
            tv: { ...baseClass.tv, kind: "includeArray", includeField: propName },
            includeField: propName,
          };
        }
      }
      return undefined;
    }

    // `rows[0]` -> rowItem
    if (ts.isElementAccessExpression(expr)) {
      const baseClass = classifyExpr(expr.expression);
      if (baseClass && baseClass.kind === "rowArray") {
        return { kind: "rowItem", tv: baseClass.tv };
      }
      if (baseClass && baseClass.kind === "includeArray") {
        return {
          kind: "includeItem",
          tv: { ...baseClass.tv, kind: "includeItem", includeField: baseClass.includeField },
          includeField: baseClass.includeField,
        };
      }
      return undefined;
    }

    // Call expressions: `list.row(id)`, `list.rows()`, `list.value()`, `cell.value()`, `rowAccessor()`
    if (ts.isCallExpression(expr)) {
      const calleeExpr = unwrapParensAndAssertions(expr.expression);
      // Direct accessor call: `rowAccessor()` (e.g. inside `<Show when={list.value()}>{(r) => r().title}</Show>`)
      if (ts.isIdentifier(calleeExpr)) {
        const tv = lookupTrackedVar(calleeExpr.text, pos);
        if (tv && (tv.kind === "rowAccessor" || tv.kind === "rowCell")) {
          return { kind: "rowItem", tv };
        }
      }
      if (ts.isPropertyAccessExpression(calleeExpr)) {
        const method = calleeExpr.name.text;
        const recvClass = classifyExpr(calleeExpr.expression);
        if (recvClass) {
          if (recvClass.kind === "viewHandle") {
            if (method === "row") return { kind: "rowCell", tv: recvClass.tv };
            if (method === "rows" || method === "values") return { kind: "rowArray", tv: recvClass.tv };
            if (method === "entries") return { kind: "rowArray", tv: recvClass.tv };
            if (method === "value") return { kind: "rowItem", tv: recvClass.tv };
          }
          if (recvClass.kind === "rowCell" && method === "value") {
            return { kind: "rowItem", tv: recvClass.tv };
          }
          if (recvClass.kind === "rowArray") {
            if (method === "find" || method === "at") return { kind: "rowItem", tv: recvClass.tv };
            if (method === "filter" || method === "slice") return { kind: "rowArray", tv: recvClass.tv };
          }
        }
      }
    }

    return undefined;
  };

  /**
   * Bind destructuring or identifier pattern against a TrackedVar source.
   */
  const bindPatternToRow = (
    pattern: ts.BindingName,
    sourceTv: TrackedVar,
    scopeStart: number,
    scopeEnd: number,
    kindOverride?: TrackedVarKind,
  ): void => {
    const kind = kindOverride ?? (sourceTv.kind === "rowArray" ? "rowItem" : sourceTv.kind);
    if (ts.isIdentifier(pattern)) {
      addTrackedVar({
        ...sourceTv,
        name: pattern.text,
        kind,
        scopeStart,
        scopeEnd,
      });
      return;
    }

    if (ts.isObjectBindingPattern(pattern)) {
      for (const el of pattern.elements) {
        if (el.dotDotDotToken) {
          const span = parsed.nodeSpan(el);
          recordWidening(
            sourceTv,
            `Rest destructuring "...${parsed.nodeText(el.name)}" captures all row properties`,
            span,
          );
          continue;
        }
        const propName = el.propertyName
          ? getPropertyKeyName(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined;
        if (!propName) {
          recordWidening(sourceTv, "Computed destructuring property widens row demand", parsed.nodeSpan(el));
          continue;
        }
        const span = parsed.nodeSpan(el);
        if (kind === "surfaceHandle") {
          if (propName === "views" && ts.isObjectBindingPattern(el.name)) {
            bindPatternToRow(el.name, sourceTv, scopeStart, scopeEnd, "surfaceHandle");
          } else if (propName === "views" && ts.isIdentifier(el.name)) {
            addTrackedVar({
              ...sourceTv,
              name: el.name.text,
              kind: "surfaceHandle",
              scopeStart,
              scopeEnd,
            });
          } else if (ts.isIdentifier(el.name)) {
            const vName =
              sourceTv.surfaceViews?.[propName] ?? viewNameMap[propName] ?? propName;
            const cKey = makeConsumerKey(
              sourceTv.consumerKind,
              findEnclosingComponentName(el),
              vName,
            );
            getOrCreateAcc(cKey, sourceTv.consumerKind, vName, span);
            addTrackedVar({
              name: el.name.text,
              kind: "viewHandle",
              viewName: vName,
              consumerKey: cKey,
              consumerKind: sourceTv.consumerKind,
              scopeStart,
              scopeEnd,
            });
          }
          continue;
        }

        // Check if this destructured property is later used as an include (e.g. `const { comments } = row; comments.length`)
        if (ts.isIdentifier(el.name)) {
          // Track potential include array on the local identifier; we record scalar column read if not solely used as count-only include
          const localName = el.name.text;
          const usedAsCountOnly = checkIfIdentifierOnlyUsedForCount(
            parsed.sourceFile,
            localName,
            scopeStart,
            scopeEnd,
            el.getEnd(),
          );
          if (usedAsCountOnly) {
            recordIncludeCountOnly(sourceTv, propName, span);
          } else {
            recordColumnRead(sourceTv, propName, span);
            addTrackedVar({
              ...sourceTv,
              name: localName,
              kind: "includeArray",
              includeField: propName,
              scopeStart,
              scopeEnd,
            });
          }
        } else {
          recordColumnRead(sourceTv, propName, span);
        }
      }
      return;
    }

    if (ts.isArrayBindingPattern(pattern)) {
      for (const el of pattern.elements) {
        if (ts.isOmittedExpression(el)) continue;
        if (sourceTv.kind === "rowArray") {
          bindPatternToRow(el.name, sourceTv, scopeStart, scopeEnd, "rowItem");
        } else if (sourceTv.kind === "includeArray") {
          bindPatternToRow(el.name, sourceTv, scopeStart, scopeEnd, "includeItem");
        }
      }
    }
  };

  // Pass 1: Bindings discovery (top-down so inner scopes see outer bindings)
  const discoverBindings = (node: ts.Node): void => {
    // 1. `const x = useView(V)` / `bridge.useView(V)` / `client.mount(V)` / `useSurface(S)` / derived row aliases
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const scope = findEnclosingScope(node);
      const scopeStart = scope.getStart(parsed.sourceFile);
      const scopeEnd = scope.getEnd();
      const init = unwrapParensAndAssertions(node.initializer);
      const compName = findEnclosingComponentName(node);

      let handled = false;
      if (ts.isCallExpression(init)) {
        const callee = extractCalleeName(init.expression);
        if (callee) {
          // useView(V) / bridge.useView(V) / client.mount(V)
          if (
            callee.name === "useView" ||
            callee.name === "mount"
          ) {
            const viewName = resolveViewArg(init.arguments[0]);
            if (viewName && ts.isIdentifier(node.name)) {
              const span = parsed.nodeSpan(node);
              const cKey = makeConsumerKey(defaultConsumerKind, compName, viewName);
              getOrCreateAcc(cKey, defaultConsumerKind, viewName, span);
              const kind = callee.name === "mount" ? "mount" : "useView";
              bindings.push({
                variableName: node.name.text,
                kind,
                viewName,
                scopeNodeStart: scopeStart,
                scopeNodeEnd: scopeEnd,
                span,
              });
              addTrackedVar({
                name: node.name.text,
                kind: "viewHandle",
                viewName,
                consumerKey: cKey,
                consumerKind: defaultConsumerKind,
                scopeStart,
                scopeEnd,
              });
              handled = true;
            }
          }

          // useSurface(S)
          if (callee.name === "useSurface") {
            const surfaceArg = init.arguments[0];
            const surfaceName =
              (surfaceArg && ts.isIdentifier(unwrapParensAndAssertions(surfaceArg))
                ? (unwrapParensAndAssertions(surfaceArg) as ts.Identifier).text
                : getStringLiteralValue(surfaceArg)) ?? "surface";
            const sViews = surfaceViewMap[surfaceName] ?? {};
            const span = parsed.nodeSpan(node);
            const syntheticSurface: TrackedVar = {
              name: ts.isIdentifier(node.name) ? node.name.text : surfaceName,
              kind: "surfaceHandle",
              viewName: surfaceName,
              surfaceName,
              surfaceViews: sViews,
              consumerKey: makeConsumerKey("surface", compName, surfaceName),
              consumerKind: "surface",
              scopeStart,
              scopeEnd,
            };
            if (ts.isIdentifier(node.name)) {
              bindings.push({
                variableName: node.name.text,
                kind: "useSurface",
                viewName: surfaceName,
                surfaceName,
                scopeNodeStart: scopeStart,
                scopeNodeEnd: scopeEnd,
                span,
              });
              addTrackedVar(syntheticSurface);
            } else {
              bindPatternToRow(node.name, syntheticSurface, scopeStart, scopeEnd, "surfaceHandle");
            }
            handled = true;
          }
        }
      }

      if (!handled) {
        const cls = classifyExpr(init);
        if (cls) {
          bindPatternToRow(node.name, cls.tv, scopeStart, scopeEnd, cls.kind);
          if (ts.isIdentifier(node.name) && (cls.kind === "rowCell" || cls.kind === "rowItem")) {
            bindings.push({
              variableName: node.name.text,
              kind: cls.kind,
              viewName: cls.tv.viewName,
              sourceBinding: cls.tv.name,
              scopeNodeStart: scopeStart,
              scopeNodeEnd: scopeEnd,
              span: parsed.nodeSpan(node),
            });
          }
        }
      }
    }

    // 2. `defineSurface({ views: { alias: V } }, (ctx) => ...)`
    if (ts.isCallExpression(node)) {
      const callee = extractCalleeName(node.expression);
      if (callee?.name === "defineSurface" && node.arguments.length >= 2) {
        const cfg = unwrapParensAndAssertions(node.arguments[0]!);
        const renderFn = unwrapParensAndAssertions(node.arguments[1]!);
        const sViews: Record<string, string> = {};
        if (ts.isObjectLiteralExpression(cfg)) {
          for (const prop of cfg.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              getPropertyKeyName(prop.name) === "views" &&
              ts.isObjectLiteralExpression(prop.initializer)
            ) {
              for (const vp of prop.initializer.properties) {
                if (ts.isPropertyAssignment(vp)) {
                  const alias = getPropertyKeyName(vp.name);
                  const vName = resolveViewArg(vp.initializer);
                  if (alias && vName) sViews[alias] = vName;
                } else if (ts.isShorthandPropertyAssignment(vp)) {
                  const alias = vp.name.text;
                  sViews[alias] = viewNameMap[alias] ?? alias;
                }
              }
            }
          }
        }
        if (
          (ts.isArrowFunction(renderFn) || ts.isFunctionExpression(renderFn)) &&
          renderFn.parameters.length > 0
        ) {
          const surfaceName = findEnclosingComponentName(node);
          const p0 = renderFn.parameters[0]!;
          const fnStart = renderFn.getStart(parsed.sourceFile);
          const fnEnd = renderFn.getEnd();
          const synthetic: TrackedVar = {
            name: ts.isIdentifier(p0.name) ? p0.name.text : surfaceName,
            kind: "surfaceHandle",
            viewName: surfaceName,
            surfaceName,
            surfaceViews: sViews,
            consumerKey: makeConsumerKey("surface", surfaceName, surfaceName),
            consumerKind: "surface",
            scopeStart: fnStart,
            scopeEnd: fnEnd,
          };
          bindings.push({
            variableName: synthetic.name,
            kind: "defineSurface",
            viewName: surfaceName,
            surfaceName,
            scopeNodeStart: fnStart,
            scopeNodeEnd: fnEnd,
            span: parsed.nodeSpan(node),
          });
          bindPatternToRow(p0.name, synthetic, fnStart, fnEnd, "surfaceHandle");
        }
      }

      // 3. `list.rows().map((row) => ...)` / `row.comments.map((c) => ...)`
      const calleeExpr = unwrapParensAndAssertions(node.expression);
      if (
        ts.isPropertyAccessExpression(calleeExpr) &&
        ARRAY_ITERATION_METHODS.has(calleeExpr.name.text) &&
        node.arguments.length >= 1
      ) {
        const recvClass = classifyExpr(calleeExpr.expression);
        const cb = unwrapParensAndAssertions(node.arguments[0]!);
        if (
          recvClass &&
          (recvClass.kind === "rowArray" || recvClass.kind === "includeArray") &&
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          cb.parameters.length >= 1
        ) {
          const p0 = cb.parameters[0]!;
          const targetKind: TrackedVarKind =
            recvClass.kind === "includeArray" ? "includeItem" : "rowItem";
          bindPatternToRow(
            p0.name,
            recvClass.tv,
            cb.getStart(parsed.sourceFile),
            cb.getEnd(),
            targetKind,
          );
        }
      }

      // 4. `h.for(list, { render: (entry) => ... })` or `h.for(list, (entry) => ...)`
      if (callee?.obj === "h" && callee.name === "for" && node.arguments.length >= 2) {
        const srcClass = classifyExpr(node.arguments[0]!);
        if (srcClass) {
          const second = unwrapParensAndAssertions(node.arguments[1]!);
          let renderCb: ts.ArrowFunction | ts.FunctionExpression | undefined;
          if (ts.isArrowFunction(second) || ts.isFunctionExpression(second)) {
            renderCb = second;
          } else if (ts.isObjectLiteralExpression(second)) {
            for (const p of second.properties) {
              if (
                ts.isPropertyAssignment(p) &&
                getPropertyKeyName(p.name) === "render"
              ) {
                const init = unwrapParensAndAssertions(p.initializer);
                if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                  renderCb = init;
                }
              }
            }
          }
          if (renderCb && renderCb.parameters.length >= 1) {
            bindPatternToRow(
              renderCb.parameters[0]!.name,
              srcClass.tv,
              renderCb.getStart(parsed.sourceFile),
              renderCb.getEnd(),
              "rowCell",
            );
          }
        }
      }
    }

    // 5. `for (const row of list.rows())`
    if (ts.isForOfStatement(node)) {
      const exprClass = classifyExpr(node.expression);
      if (exprClass && (exprClass.kind === "rowArray" || exprClass.kind === "includeArray")) {
        const targetKind: TrackedVarKind =
          exprClass.kind === "includeArray" ? "includeItem" : "rowItem";
        if (ts.isVariableDeclarationList(node.initializer) && node.initializer.declarations[0]) {
          bindPatternToRow(
            node.initializer.declarations[0].name,
            exprClass.tv,
            node.getStart(parsed.sourceFile),
            node.getEnd(),
            targetKind,
          );
        }
      }
    }

    // 6. JSX `<For each={...}>{(row) => ...}</For>` & `<Show when={...}>{(r) => ...}</Show>`
    if (ts.isJsxElement(node)) {
      const tagName = parsed.nodeText(node.openingElement.tagName);
      if (tagName === "For" || tagName === "Show") {
        const propName = tagName === "For" ? "each" : "when";
        let srcExpr: ts.Expression | undefined;
        let isKeyed = false;
        for (const attr of node.openingElement.attributes.properties) {
          if (ts.isJsxAttribute(attr)) {
            const aName = parsed.nodeText(attr.name);
            if (aName === propName && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
              srcExpr = attr.initializer.expression;
            }
            if (aName === "keyed") {
              isKeyed =
                !attr.initializer ||
                (ts.isJsxExpression(attr.initializer) &&
                  attr.initializer.expression?.kind !== ts.SyntaxKind.FalseKeyword);
            }
          }
        }
        if (srcExpr) {
          const srcClass = classifyExpr(srcExpr);
          if (srcClass) {
            for (const ch of node.children) {
              if (ts.isJsxExpression(ch) && ch.expression) {
                const cb = unwrapParensAndAssertions(ch.expression);
                if (
                  (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
                  cb.parameters.length >= 1
                ) {
                  const p0 = cb.parameters[0]!;
                  let paramKind: TrackedVarKind = "rowItem";
                  if (tagName === "For") {
                    paramKind =
                      srcClass.kind === "includeArray" ? "includeItem" : "rowItem";
                  } else {
                    // Solid 2 `<Show>`: non-keyed passes Accessor<T>, keyed passes T
                    paramKind = isKeyed ? "rowItem" : "rowAccessor";
                  }
                  bindPatternToRow(
                    p0.name,
                    srcClass.tv,
                    cb.getStart(parsed.sourceFile),
                    cb.getEnd(),
                    paramKind,
                  );
                }
              }
            }
          }
        }
      }
    }

    ts.forEachChild(node, discoverBindings);
  };

  discoverBindings(parsed.sourceFile);

  // Pass 2: Collect all field reads, include count-only reads, and conservative widenings
  const analyzeReads = (node: ts.Node): void => {
    // Record view reactive read calls for UIVM403 diagnostics
    if (ts.isCallExpression(node)) {
      const callee = unwrapParensAndAssertions(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const recv = unwrapParensAndAssertions(callee.expression);
        if (ts.isIdentifier(recv)) {
          const tv = lookupTrackedVar(recv.text, recv.getStart(parsed.sourceFile));
          if (
            tv &&
            ((tv.kind === "viewHandle" && (VIEW_LIST_METHODS.has(method) || VIEW_SINGLE_METHODS.has(method))) ||
              (tv.kind === "rowCell" && method === "value"))
          ) {
            viewCallSites.push({
              variableName: recv.text,
              viewName: tv.viewName,
              method,
              node,
              span: parsed.nodeSpan(node),
            });
          }
        }
      }
    }

    // Property access on a rowItem, `cell.value()?.col`, `list.value()?.col`, or includeItem
    if (ts.isPropertyAccessExpression(node)) {
      const propName = node.name.text;
      const base = unwrapParensAndAssertions(node.expression);
      const baseClass = classifyExpr(base);

      if (baseClass && (baseClass.kind === "rowItem" || baseClass.kind === "includeItem")) {
        // Check if parent is `.length` or `.count()` on a nested relation: `row.comments.length`
        const parent = node.parent;
        if (
          baseClass.kind === "rowItem" &&
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node
        ) {
          const nextProp = parent.name.text;
          if (nextProp === "length") {
            recordIncludeCountOnly(baseClass.tv, propName, parsed.nodeSpan(parent));
            return;
          }
          if (
            nextProp === "count" &&
            parent.parent &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.expression === parent
          ) {
            recordIncludeCountOnly(baseClass.tv, propName, parsed.nodeSpan(parent.parent));
            return;
          }
          if (ARRAY_ITERATION_METHODS.has(nextProp)) {
            // Child reads will be captured via the iteration callback in Pass 1 + Pass 2
            return;
          }
        }

        // Check if `row.comments` is passed to `<For each={row.comments}>`
        if (
          baseClass.kind === "rowItem" &&
          parent &&
          ts.isJsxExpression(parent) &&
          parent.parent &&
          ts.isJsxAttribute(parent.parent) &&
          parsed.nodeText(parent.parent.name) === "each"
        ) {
          return;
        }

        recordColumnRead(baseClass.tv, propName, parsed.nodeSpan(node));
        return;
      }

      // Direct `.length` or `.count()` on a destructured/aliased includeArray variable
      if (baseClass && baseClass.kind === "includeArray" && baseClass.includeField) {
        if (propName === "length") {
          recordIncludeCountOnly(baseClass.tv, baseClass.includeField, parsed.nodeSpan(node));
          return;
        }
        if (
          propName === "count" &&
          node.parent &&
          ts.isCallExpression(node.parent) &&
          node.parent.expression === node
        ) {
          recordIncludeCountOnly(baseClass.tv, baseClass.includeField, parsed.nodeSpan(node.parent));
          return;
        }
      }
    }

    // Element access: `row["title"]` (static) vs `row[k]` (dynamic widening!)
    if (ts.isElementAccessExpression(node)) {
      const baseClass = classifyExpr(node.expression);
      if (baseClass && (baseClass.kind === "rowItem" || baseClass.kind === "includeItem")) {
        const keyLit = getStringLiteralValue(unwrapParensAndAssertions(node.argumentExpression));
        if (keyLit) {
          recordColumnRead(baseClass.tv, keyLit, parsed.nodeSpan(node));
        } else {
          recordWidening(
            baseClass.tv,
            `Dynamic subscript access "${parsed.nodeText(node)}" widens row demand to "*"`,
            parsed.nodeSpan(node),
          );
        }
        return;
      }
    }

    // Object spread: `{ ...row }`
    if (ts.isSpreadAssignment(node)) {
      const cls = classifyExpr(node.expression);
      if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem")) {
        recordWidening(
          cls.tv,
          `Object spread "${parsed.nodeText(node)}" widens row demand to "*"`,
          parsed.nodeSpan(node),
        );
      }
    }

    // JSX spread: `<Card {...row} />`
    if (ts.isJsxSpreadAttribute(node)) {
      const cls = classifyExpr(node.expression);
      if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem")) {
        recordWidening(
          cls.tv,
          `JSX spread "{...${parsed.nodeText(node.expression)}}" widens row demand to "*"`,
          parsed.nodeSpan(node),
        );
      }
    }

    // Passing `row` directly as an argument to a call: `opaqueFn(row)`
    if (ts.isCallExpression(node)) {
      const calleeInfo = extractCalleeName(node.expression);
      const isSafeCheck = calleeInfo && !calleeInfo.obj && SAFE_VALUE_CHECK_CALLS.has(calleeInfo.name);
      if (!isSafeCheck) {
        const localFn =
          calleeInfo && !calleeInfo.obj ? localFunctions.get(calleeInfo.name) : undefined;

        for (let idx = 0; idx < node.arguments.length; idx++) {
          const arg = node.arguments[idx]!;
          const cleanArg = unwrapParensAndAssertions(arg);
          const argClass = classifyExpr(cleanArg);
          if (argClass && (argClass.kind === "rowItem" || argClass.kind === "includeItem")) {
            // If it's a local function in this file, trace its parameter non-recursively; else widen to "*"!
            if (localFn && localFn.parameters[idx]) {
              traceLocalFunctionParam(
                parsed,
                localFn,
                idx,
                argClass.tv,
                recordColumnRead,
                recordIncludeCountOnly,
                recordWidening,
              );
            } else {
              const fnLabel = parsed.nodeText(node.expression);
              recordWidening(
                argClass.tv,
                `Row passed to opaque function "${fnLabel}(...)" widens demand to "*"`,
                parsed.nodeSpan(arg),
              );
            }
          }
        }
      }
    }

    // Passing `row` directly as a JSX prop to an external component: `<ExternalCard row={item} />`
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      const attrExpr = unwrapParensAndAssertions(node.initializer.expression);
      const attrClass = classifyExpr(attrExpr);
      if (attrClass && (attrClass.kind === "rowItem" || attrClass.kind === "includeItem")) {
        // Ignore `<Show when={item}>` (handled structurally, not an opaque escape)
        const opening = node.parent?.parent;
        if (opening && (ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening))) {
          const tag = parsed.nodeText(opening.tagName);
          const propName = parsed.nodeText(node.name);
          if (tag === "Show" && propName === "when") {
            // Safe
          } else if (tag === "For" && propName === "each") {
            // Safe
          } else if (/^[A-Z]/.test(tag)) {
            const localComp = localFunctions.get(tag);
            if (localComp && localComp.parameters[0]) {
              traceLocalComponentProp(
                parsed,
                localComp,
                propName,
                attrClass.tv,
                recordColumnRead,
                recordIncludeCountOnly,
                recordWidening,
              );
            } else {
              recordWidening(
                attrClass.tv,
                `Row passed to external component "<${tag} ${propName}={...}>" widens demand to "*"`,
                parsed.nodeSpan(node),
              );
            }
          }
        }
      }
    }

    // Spread element in array/call: `fn(...rows)`
    if (ts.isSpreadElement(node)) {
      const cls = classifyExpr(node.expression);
      if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem")) {
        recordWidening(
          cls.tv,
          `Spread element "${parsed.nodeText(node)}" widens row demand to "*"`,
          parsed.nodeSpan(node),
        );
      }
    }

    // Direct escape of row identifier in truthiness check is safe; check other nodes recursively
    ts.forEachChild(node, analyzeReads);
  };

  analyzeReads(parsed.sourceFile);

  // Convert accumulators to deterministic FieldDemand[]
  const demands: FieldDemand[] = [];
  for (const acc of accumulators.values()) {
    const includeFields: FieldDemandInclude[] = [];
    for (const [field, inc] of [...acc.includes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (inc.columns === "*") {
        includeFields.push({ field, columns: "*" });
      } else if (inc.columns === "count-only") {
        includeFields.push({ field, columns: "count-only" });
      } else {
        includeFields.push({ field, columns: [...inc.columns].sort() });
      }
    }

    // Only emit a demand if we observed at least one column, include, or widening
    if (!acc.widened && acc.columns.size === 0 && includeFields.length === 0) {
      continue;
    }

    demands.push({
      consumerId: acc.consumerId,
      consumerKind: acc.consumerKind,
      viewName: acc.viewName,
      columns: acc.widened ? "*" : [...acc.columns].sort(),
      ...(includeFields.length > 0 ? { includeFields } : {}),
      reasons: [...acc.reasons].sort(),
      confidence: acc.widened ? "inferred" : "proven",
      sourceSpan: acc.wideningSpan ?? acc.firstSpan,
      ...(acc.wideningReason ? { wideningReason: acc.wideningReason } : {}),
    });
  }

  return {
    demands,
    bindings,
    viewHandleNames,
    rowReads,
    viewCallSites,
  };
}

function checkIfIdentifierOnlyUsedForCount(
  sf: ts.SourceFile,
  identName: string,
  scopeStart: number,
  scopeEnd: number,
  afterPos: number,
): boolean {
  let sawCount = false;
  let sawOther = false;
  const visit = (n: ts.Node): void => {
    const start = n.getStart(sf);
    if (n.getEnd() < scopeStart || start > scopeEnd) return;
    if (ts.isIdentifier(n) && n.text === identName && start >= afterPos) {
      const p = n.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === n) {
        if (p.name.text === "length") {
          sawCount = true;
          return;
        }
        if (
          p.name.text === "count" &&
          p.parent &&
          ts.isCallExpression(p.parent) &&
          p.parent.expression === p
        ) {
          sawCount = true;
          return;
        }
      }
      if (!isTruthinessOrNullCheck(n)) {
        sawOther = true;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return sawCount && !sawOther;
}

function traceLocalFunctionParam(
  parsed: ParsedSource,
  fn: ts.FunctionLikeDeclaration,
  paramIdx: number,
  tv: TrackedVar,
  recordCol: (tv: TrackedVar, col: string, span: SpanInfo) => void,
  recordIncCount: (tv: TrackedVar, field: string, span: SourceSpan) => void,
  recordWide: (tv: TrackedVar, reason: string, span: SourceSpan) => void,
): void {
  const param = fn.parameters[paramIdx];
  if (!param || !fn.body) return;
  if (ts.isObjectBindingPattern(param.name)) {
    for (const el of param.name.elements) {
      if (el.dotDotDotToken) {
        recordWide(tv, "Rest destructuring in helper widens demand to \"*\"", parsed.nodeSpan(el));
      } else {
        const key = el.propertyName
          ? getPropertyKeyName(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined;
        if (key) recordCol(tv, key, parsed.nodeSpan(el));
      }
    }
    return;
  }
  if (!ts.isIdentifier(param.name)) return;
  const pName = param.name.text;
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === pName && n !== param.name) {
      const p = n.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === n) {
        const prop = p.name.text;
        if (
          p.parent &&
          ts.isPropertyAccessExpression(p.parent) &&
          p.parent.expression === p &&
          p.parent.name.text === "length"
        ) {
          recordIncCount(tv, prop, parsed.nodeSpan(p.parent));
          return;
        }
        recordCol(tv, prop, parsed.nodeSpan(p));
        return;
      }
      if (p && ts.isElementAccessExpression(p) && p.expression === n) {
        const lit = getStringLiteralValue(unwrapParensAndAssertions(p.argumentExpression));
        if (lit) recordCol(tv, lit, parsed.nodeSpan(p));
        else recordWide(tv, `Dynamic access in helper widens demand to "*"`, parsed.nodeSpan(p));
        return;
      }
      if (p && (ts.isSpreadAssignment(p) || ts.isJsxSpreadAttribute(p))) {
        recordWide(tv, `Spread in helper widens demand to "*"`, parsed.nodeSpan(p));
        return;
      }
      if (!isTruthinessOrNullCheck(n)) {
        recordWide(tv, `Row parameter escapes in local helper`, parsed.nodeSpan(n));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
}

function traceLocalComponentProp(
  parsed: ParsedSource,
  comp: ts.FunctionLikeDeclaration,
  propName: string,
  tv: TrackedVar,
  recordCol: (tv: TrackedVar, col: string, span: SpanInfo) => void,
  recordIncCount: (tv: TrackedVar, field: string, span: SourceSpan) => void,
  recordWide: (tv: TrackedVar, reason: string, span: SourceSpan) => void,
): void {
  const param = comp.parameters[0];
  if (!param || !comp.body) return;
  if (!ts.isIdentifier(param.name)) {
    recordWide(tv, `Destructured component props cannot be statically narrowed`, parsed.nodeSpan(param));
    return;
  }
  const propsIdent = param.name.text;
  const visit = (n: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === propsIdent &&
      n.name.text === propName
    ) {
      const p = n.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === n) {
        const col = p.name.text;
        if (
          p.parent &&
          ts.isPropertyAccessExpression(p.parent) &&
          p.parent.expression === p &&
          p.parent.name.text === "length"
        ) {
          recordIncCount(tv, col, parsed.nodeSpan(p.parent));
          return;
        }
        recordCol(tv, col, parsed.nodeSpan(p));
        return;
      }
      if (p && (ts.isSpreadAssignment(p) || ts.isJsxSpreadAttribute(p))) {
        recordWide(tv, `Spread of component prop "${propName}" widens demand to "*"`, parsed.nodeSpan(p));
        return;
      }
      if (!isTruthinessOrNullCheck(n)) {
        recordWide(tv, `Component prop "${propName}" escapes`, parsed.nodeSpan(n));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(comp.body);
}

// ============================================================================
// Public Entry Points
// ============================================================================

/**
 * Extract UIVM `FieldDemand[]` from a single `.tsx`, `.jsx`, `.ts`, or `.js` file.
 */
export function extractFieldDemands(
  code: string,
  filename: string,
  options?: ExtractFieldDemandsOptions,
): readonly FieldDemand[] {
  const parser = options?.parser ?? defaultParserAdapter;
  const parsed = parser.parse(code, filename);
  return extractModuleBindingsAndDemands(parsed, options).demands;
}

/**
 * Extract UIVM `FieldDemand[]` across an entire project's file map, resolving
 * cross-file `view(...)` / `defineView(...)` / `defineSurface(...)` symbol names
 * automatically so demands match `ApplicationGraph` canonical view names.
 */
export function extractProjectFieldDemands(
  files: Readonly<Record<string, string>>,
  options?: { readonly parser?: ParserAdapter },
): readonly FieldDemand[] {
  const parser = options?.parser ?? defaultParserAdapter;
  const parsedFiles: ParsedSource[] = [];
  const globalViewNames: Record<string, string> = {};
  const globalSurfaceViews: Record<string, Record<string, string>> = {};

  for (const filename of Object.keys(files).sort()) {
    const code = files[filename]!;
    const parsed = parser.parse(code, filename);
    parsedFiles.push(parsed);
    const local = discoverSymbolMapsInFile(parsed);
    Object.assign(globalViewNames, local.viewNames);
    Object.assign(globalSurfaceViews, local.surfaceViews);
  }

  // Re-resolve surface view aliases against globalViewNames
  for (const [sName, aliases] of Object.entries(globalSurfaceViews)) {
    for (const [alias, target] of Object.entries(aliases)) {
      if (globalViewNames[target]) {
        aliases[alias] = globalViewNames[target]!;
      }
    }
    globalSurfaceViews[sName] = aliases;
  }

  const allDemands: FieldDemand[] = [];
  for (const parsed of parsedFiles) {
    const analysis = extractModuleBindingsAndDemands(parsed, {
      parser,
      viewNameMap: globalViewNames,
      surfaceViewMap: globalSurfaceViews,
    });
    allDemands.push(...analysis.demands);
  }

  return allDemands;
}
