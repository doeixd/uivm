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
  /** Maps namespace import identifiers (e.g. `import * as views from "./v"`) to `{ exportName -> viewName }`. */
  readonly namespaceViewMap?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Identifier names known to be ambiguous (e.g. conflicting `export *`), treated as unknown. */
  readonly ambiguousViewNames?: ReadonlySet<string>;
  /**
   * Declared relation/include field names per canonical view name.
   * When provided (even as `{}`), `.length` only produces a `"count-only"` include demand
   * for properties explicitly present in `knownRelations[viewName]`; all other `.length`
   * accesses record a scalar column read so scalar strings/arrays are never pruned.
   */
  readonly knownRelations?: Readonly<Record<string, readonly string[] | ReadonlySet<string>>>;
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
  | "includeItem"
  | "shadow";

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

export interface DiscoveredFileSymbols {
  readonly viewNames: Record<string, string>;
  readonly surfaceViews: Record<string, Record<string, string>>;
  readonly viewRelations: Record<string, string[]>;
  readonly fragmentRelations: Record<string, string[]>;
  readonly viewFragmentRefs: Record<string, string[]>;
  readonly ambiguousLocalNames: ReadonlySet<string>;
}

function collectIncludeKeysFromObject(obj: ts.ObjectLiteralExpression, out: Set<string>): void {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop.name);
      const init = unwrapParensAndAssertions(prop.initializer);
      if (key && ts.isCallExpression(init)) {
        const c = extractCalleeName(init.expression);
        if (c && (c.name === "include" || c.name === "includeFragment")) {
          out.add(key);
        }
      }
    }
  }
}

function collectViewRelationsFromCall(
  call: ts.CallExpression,
  relOut: Set<string>,
  fragRefsOut: Set<string>,
): void {
  const walk = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      collectIncludeKeysFromObject(n, relOut);
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrapParensAndAssertions(n.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "select"
      ) {
        const recv = unwrapParensAndAssertions(callee.expression);
        if (ts.isIdentifier(recv)) {
          fragRefsOut.add(recv.text);
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(call);
}

export function discoverSymbolMapsInFile(
  parsed: ParsedSource,
): DiscoveredFileSymbols {
  const viewNames: Record<string, string> = {};
  const surfaceViews: Record<string, Record<string, string>> = {};
  const viewRelationsMap = new Map<string, Set<string>>();
  const fragmentRelationsMap = new Map<string, Set<string>>();
  const viewFragmentRefsMap = new Map<string, Set<string>>();
  const ambiguousLocalNames = new Set<string>();

  const recordViewName = (varName: string, canonical: string): void => {
    if (varName in viewNames && viewNames[varName] !== canonical) {
      delete viewNames[varName];
      ambiguousLocalNames.add(varName);
      return;
    }
    if (!ambiguousLocalNames.has(varName)) {
      viewNames[varName] = canonical;
    }
  };

  const resolveViewExpr = (expr: ts.Expression): string | undefined => {
    const clean = unwrapParensAndAssertions(expr);
    const lit = getStringLiteralValue(clean);
    if (lit) return lit;
    if (ts.isIdentifier(clean)) {
      if (ambiguousLocalNames.has(clean.text)) return undefined;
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
          // fragment(table, { id: true, comments: includeFragment(...) })
          if (callee.name === "fragment" || callee.name === "defineFragment") {
            const rels = fragmentRelationsMap.get(varName) ?? new Set<string>();
            for (const arg of init.arguments) {
              const cleanArg = unwrapParensAndAssertions(arg);
              if (ts.isObjectLiteralExpression(cleanArg)) {
                collectIncludeKeysFromObject(cleanArg, rels);
              }
            }
            if (rels.size > 0) {
              fragmentRelationsMap.set(varName, rels);
            }
          }

          // view("issues", ...) / derivedView("...", ...) / derivedValue("...", ...)
          if (
            callee.name === "view" ||
            callee.name === "derivedView" ||
            callee.name === "derivedValue"
          ) {
            const first = init.arguments[0];
            let canonical: string | undefined = getStringLiteralValue(first);
            if (!canonical && first && ts.isObjectLiteralExpression(first)) {
              for (const prop of first.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  getPropertyKeyName(prop.name) === "name"
                ) {
                  canonical = getStringLiteralValue(prop.initializer);
                }
              }
            }
            if (canonical) {
              recordViewName(varName, canonical);
              const rels = viewRelationsMap.get(canonical) ?? new Set<string>();
              const fRefs = viewFragmentRefsMap.get(canonical) ?? new Set<string>();
              collectViewRelationsFromCall(init, rels, fRefs);
              viewRelationsMap.set(canonical, rels);
              if (fRefs.size > 0) viewFragmentRefsMap.set(canonical, fRefs);
            }
          }
          // defineView({ name: "issues", ... })
          if (callee.name === "defineView" || callee.name === "defineDerivedView") {
            const first = init.arguments[0];
            let canonical: string | undefined;
            if (first && ts.isObjectLiteralExpression(first)) {
              for (const prop of first.properties) {
                if (
                  ts.isPropertyAssignment(prop) &&
                  getPropertyKeyName(prop.name) === "name"
                ) {
                  canonical = getStringLiteralValue(prop.initializer);
                }
              }
            }
            if (canonical) {
              recordViewName(varName, canonical);
              const rels = viewRelationsMap.get(canonical) ?? new Set<string>();
              const fRefs = viewFragmentRefsMap.get(canonical) ?? new Set<string>();
              collectViewRelationsFromCall(init, rels, fRefs);
              viewRelationsMap.set(canonical, rels);
              if (fRefs.size > 0) viewFragmentRefsMap.set(canonical, fRefs);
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
                      if (!ambiguousLocalNames.has(alias)) {
                        map[alias] = viewNames[alias] ?? alias;
                      }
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

  // Resolve same-file fragment relation references into viewRelations
  for (const [vName, fRefs] of viewFragmentRefsMap.entries()) {
    const rels = viewRelationsMap.get(vName) ?? new Set<string>();
    for (const ref of fRefs) {
      for (const r of fragmentRelationsMap.get(ref) ?? []) {
        rels.add(r);
      }
    }
    viewRelationsMap.set(vName, rels);
  }

  const viewRelations: Record<string, string[]> = {};
  for (const [k, s] of viewRelationsMap.entries()) {
    viewRelations[k] = [...s].sort();
  }
  const fragmentRelations: Record<string, string[]> = {};
  for (const [k, s] of fragmentRelationsMap.entries()) {
    fragmentRelations[k] = [...s].sort();
  }
  const viewFragmentRefs: Record<string, string[]> = {};
  for (const [k, s] of viewFragmentRefsMap.entries()) {
    viewFragmentRefs[k] = [...s].sort();
  }

  return { viewNames, surfaceViews, viewRelations, fragmentRelations, viewFragmentRefs, ambiguousLocalNames };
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
  const namespaceViewMap: Readonly<Record<string, Readonly<Record<string, string>>>> =
    options?.namespaceViewMap ?? {};
  const ambiguousViewNames = new Set<string>([
    ...localMaps.ambiguousLocalNames,
    ...(options?.ambiguousViewNames ?? []),
  ]);

  const hasExplicitRelationSchema =
    options?.knownRelations !== undefined || Object.keys(localMaps.viewRelations).length > 0;
  const knownRelationsMap = new Map<string, Set<string>>();
  for (const [vName, rels] of Object.entries(localMaps.viewRelations)) {
    knownRelationsMap.set(vName, new Set(rels));
  }
  if (options?.knownRelations) {
    for (const [vName, rels] of Object.entries(options.knownRelations)) {
      const existing = knownRelationsMap.get(vName) ?? new Set<string>();
      for (const r of rels) existing.add(r);
      knownRelationsMap.set(vName, existing);
    }
  }

  const isKnownRelation = (viewName: string, propName: string): boolean => {
    if (!hasExplicitRelationSchema) {
      // Standalone single-file extraction without schema/relation definitions
      return true;
    }
    return knownRelationsMap.get(viewName)?.has(propName) ?? false;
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

  const isLocallyShadowedIdent = (identNode: ts.Identifier): boolean => {
    const name = identNode.text;
    const pos = identNode.getStart(parsed.sourceFile);
    let cur: ts.Node | undefined = identNode.parent;
    while (cur && !ts.isSourceFile(cur)) {
      if (
        (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) &&
        cur.parameters.some((p) => bindingPatternContainsIdent(p.name, name))
      ) {
        return true;
      }
      if (ts.isBlock(cur)) {
        for (const stmt of cur.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (
                bindingPatternContainsIdent(decl.name, name) &&
                decl.getStart(parsed.sourceFile) <= pos &&
                !(decl.initializer && pos >= decl.initializer.getStart(parsed.sourceFile) && pos <= decl.initializer.getEnd())
              ) {
                return true;
              }
            }
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  const resolveViewArg = (arg: ts.Expression | undefined): string | undefined => {
    if (!arg) return undefined;
    const clean = unwrapParensAndAssertions(arg);
    const lit = getStringLiteralValue(clean);
    if (lit) return lit;
    if (ts.isIdentifier(clean)) {
      if (ambiguousViewNames.has(clean.text)) return undefined;
      if (isLocallyShadowedIdent(clean)) return undefined;
      if (clean.text in viewNameMap) return viewNameMap[clean.text];
      return options?.viewNameMap === undefined ? clean.text : undefined;
    }
    if (ts.isPropertyAccessExpression(clean)) {
      const base = unwrapParensAndAssertions(clean.expression);
      const prop = clean.name.text;
      if (ts.isIdentifier(base) && namespaceViewMap[base.text]) {
        return namespaceViewMap[base.text]![prop];
      }
      if (ambiguousViewNames.has(prop)) return undefined;
      return viewNameMap[prop] ?? (options?.viewNameMap === undefined ? prop : undefined);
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
    return best && best.kind !== "shadow" ? best : undefined;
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
          const usedAsCountOnly =
            isKnownRelation(sourceTv.viewName, propName) &&
            checkIfIdentifierOnlyUsedForCount(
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
            if (isKnownRelation(sourceTv.viewName, propName)) {
              addTrackedVar({
                ...sourceTv,
                name: localName,
                kind: "includeArray",
                includeField: propName,
                scopeStart,
                scopeEnd,
              });
            }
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
        } else if (ts.isIdentifier(node.name)) {
          // Record lexical shadow so a local non-view variable hides any outer tracked variable
          addTrackedVar({
            name: node.name.text,
            kind: "shadow",
            viewName: "",
            consumerKey: "",
            consumerKind: defaultConsumerKind,
            scopeStart,
            scopeEnd,
          });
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
            if (isKnownRelation(baseClass.tv.viewName, propName)) {
              recordIncludeCountOnly(baseClass.tv, propName, parsed.nodeSpan(parent));
            } else {
              // Scalar string/array `.length` requires the scalar column itself!
              recordColumnRead(baseClass.tv, propName, parsed.nodeSpan(node));
            }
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
            if (!isKnownRelation(baseClass.tv.viewName, propName)) {
              recordColumnRead(baseClass.tv, propName, parsed.nodeSpan(node));
            }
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
          if (!isKnownRelation(baseClass.tv.viewName, propName)) {
            recordColumnRead(baseClass.tv, propName, parsed.nodeSpan(node));
          }
          return;
        }

        recordColumnRead(baseClass.tv, propName, parsed.nodeSpan(node));
        return;
      }

      // Direct `.length` or `.count()` on a destructured/aliased includeArray variable
      if (baseClass && baseClass.kind === "includeArray" && baseClass.includeField) {
        if (propName === "length") {
          if (isKnownRelation(baseClass.tv.viewName, baseClass.includeField)) {
            recordIncludeCountOnly(baseClass.tv, baseClass.includeField, parsed.nodeSpan(node));
          } else {
            recordColumnRead(baseClass.tv, baseClass.includeField, parsed.nodeSpan(node));
          }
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
          const parent = node.parent;
          if (
            baseClass.kind === "rowItem" &&
            parent &&
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === node &&
            parent.name.text === "length" &&
            isKnownRelation(baseClass.tv.viewName, keyLit)
          ) {
            recordIncludeCountOnly(baseClass.tv, keyLit, parsed.nodeSpan(parent));
            return;
          }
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

    // Passing `row` or `list.rows()` directly as an argument to a call: `opaqueFn(row)`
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
                isKnownRelation,
              );
            } else {
              const fnLabel = parsed.nodeText(node.expression);
              recordWidening(
                argClass.tv,
                `Row passed to opaque function "${fnLabel}(...)" widens demand to "*"`,
                parsed.nodeSpan(arg),
              );
            }
          } else if (argClass && argClass.kind === "rowArray") {
            const fnLabel = parsed.nodeText(node.expression);
            recordWidening(
              argClass.tv,
              `Rows array passed to opaque function "${fnLabel}(...)" widens demand to "*"`,
              parsed.nodeSpan(arg),
            );
          }
        }
      }
    }

    // Passing `row` directly as a JSX prop to an external component: `<ExternalCard row={item} />`
    if (ts.isJsxAttribute(node) && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      const attrExpr = unwrapParensAndAssertions(node.initializer.expression);
      const attrClass = classifyExpr(attrExpr);
      if (attrClass && (attrClass.kind === "rowItem" || attrClass.kind === "includeItem" || attrClass.kind === "rowArray")) {
        // Ignore `<Show when={item}>` and `<For each={rows}>` (handled structurally, not an opaque escape)
        const opening = node.parent?.parent;
        if (opening && (ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening))) {
          const tag = parsed.nodeText(opening.tagName);
          const propName = parsed.nodeText(node.name);
          if (tag === "Show" && propName === "when") {
            // Safe
          } else if (tag === "For" && propName === "each") {
            // Safe
          } else if (/^[A-Z]/.test(tag)) {
            if (attrClass.kind === "rowArray") {
              recordWidening(
                attrClass.tv,
                `Rows array passed to component "<${tag} ${propName}={...}>" widens demand to "*"`,
                parsed.nodeSpan(node),
              );
            } else {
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
                  isKnownRelation,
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
    }

    // Unprovable row consumption: storing row in object literal `{ r: row }` / `{ row }`, array `[row]`, returning row directly, or assigning row
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const valExpr = ts.isShorthandPropertyAssignment(node) ? node.name : node.initializer;
      const cls = classifyExpr(valExpr);
      if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem")) {
        recordWidening(
          cls.tv,
          `Row stored in object literal "${parsed.nodeText(node)}" widens demand to "*"`,
          parsed.nodeSpan(node),
        );
      }
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (const el of node.elements) {
        if (ts.isSpreadElement(el)) continue;
        const cls = classifyExpr(el);
        if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem")) {
          recordWidening(
            cls.tv,
            `Row stored in array literal widens demand to "*"`,
            parsed.nodeSpan(el),
          );
        }
      }
    }
    if (ts.isReturnStatement(node) && node.expression) {
      const cls = classifyExpr(node.expression);
      if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem")) {
        recordWidening(
          cls.tv,
          `Row returned directly widens demand to "*"`,
          parsed.nodeSpan(node),
        );
      }
    }

    // Spread element in array/call: `fn(...rows)`
    if (ts.isSpreadElement(node)) {
      const cls = classifyExpr(node.expression);
      if (cls && (cls.kind === "rowItem" || cls.kind === "includeItem" || cls.kind === "rowArray")) {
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

function bindingPatternContainsIdent(pattern: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  if (ts.isObjectBindingPattern(pattern)) {
    return pattern.elements.some((el) => bindingPatternContainsIdent(el.name, name));
  }
  if (ts.isArrayBindingPattern(pattern)) {
    return pattern.elements.some((el) => !ts.isOmittedExpression(el) && bindingPatternContainsIdent(el.name, name));
  }
  return false;
}

function isIdentShadowedWithinFn(
  parsed: ParsedSource,
  ident: ts.Identifier,
  fnBody: ts.Node,
  paramName: string,
): boolean {
  let cur: ts.Node | undefined = ident.parent;
  const pos = ident.getStart(parsed.sourceFile);
  while (cur && cur !== fnBody) {
    if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur)) &&
      cur.parameters.some((p) => bindingPatternContainsIdent(p.name, paramName))
    ) {
      return true;
    }
    if (ts.isBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (
              bindingPatternContainsIdent(decl.name, paramName) &&
              decl.getStart(parsed.sourceFile) <= pos
            ) {
              return true;
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

function isIdentPropertyName(n: ts.Identifier): boolean {
  const p = n.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
  if (ts.isPropertyAssignment(p) && p.name === n) return true;
  if (ts.isMethodDeclaration(p) && p.name === n) return true;
  if (ts.isBindingElement(p) && p.propertyName === n) return true;
  if (ts.isJsxAttribute(p) && p.name === n) return true;
  if (ts.isTypeReferenceNode(p)) return true;
  return false;
}

function traceRowExprUsage(
  parsed: ParsedSource,
  rowExpr: ts.Node,
  tv: TrackedVar,
  label: string,
  recordCol: (tv: TrackedVar, col: string, span: SpanInfo) => void,
  recordIncCount: (tv: TrackedVar, field: string, span: SourceSpan) => void,
  recordWide: (tv: TrackedVar, reason: string, span: SourceSpan) => void,
  isKnownRelation: (viewName: string, propName: string) => boolean,
): void {
  const p = rowExpr.parent;
  if (p && ts.isPropertyAccessExpression(p) && p.expression === rowExpr) {
    const col = p.name.text;
    if (
      p.parent &&
      ts.isPropertyAccessExpression(p.parent) &&
      p.parent.expression === p &&
      p.parent.name.text === "length" &&
      isKnownRelation(tv.viewName, col)
    ) {
      recordIncCount(tv, col, parsed.nodeSpan(p.parent));
      return;
    }
    if (
      p.parent &&
      ts.isPropertyAccessExpression(p.parent) &&
      p.parent.expression === p &&
      p.parent.name.text === "count" &&
      p.parent.parent &&
      ts.isCallExpression(p.parent.parent) &&
      p.parent.parent.expression === p.parent
    ) {
      recordIncCount(tv, col, parsed.nodeSpan(p.parent.parent));
      return;
    }
    recordCol(tv, col, parsed.nodeSpan(p));
    return;
  }
  if (p && ts.isElementAccessExpression(p) && p.expression === rowExpr) {
    const lit = getStringLiteralValue(unwrapParensAndAssertions(p.argumentExpression));
    if (lit) {
      if (
        p.parent &&
        ts.isPropertyAccessExpression(p.parent) &&
        p.parent.expression === p &&
        p.parent.name.text === "length" &&
        isKnownRelation(tv.viewName, lit)
      ) {
        recordIncCount(tv, lit, parsed.nodeSpan(p.parent));
        return;
      }
      recordCol(tv, lit, parsed.nodeSpan(p));
    } else {
      recordWide(tv, `Dynamic access on ${label} widens demand to "*"`, parsed.nodeSpan(p));
    }
    return;
  }
  if (p && (ts.isSpreadAssignment(p) || ts.isJsxSpreadAttribute(p))) {
    recordWide(tv, `Spread of ${label} widens demand to "*"`, parsed.nodeSpan(p));
    return;
  }
  if (!isTruthinessOrNullCheck(rowExpr)) {
    recordWide(tv, `${label} escapes`, parsed.nodeSpan(rowExpr));
  }
}

function traceLocalFunctionParam(
  parsed: ParsedSource,
  fn: ts.FunctionLikeDeclaration,
  paramIdx: number,
  tv: TrackedVar,
  recordCol: (tv: TrackedVar, col: string, span: SpanInfo) => void,
  recordIncCount: (tv: TrackedVar, field: string, span: SourceSpan) => void,
  recordWide: (tv: TrackedVar, reason: string, span: SourceSpan) => void,
  isKnownRelation: (viewName: string, propName: string) => boolean,
): void {
  const param = fn.parameters[paramIdx];
  if (!param || !fn.body) {
    recordWide(tv, `Local helper parameter cannot be statically analyzed`, parsed.nodeSpan(fn));
    return;
  }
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
        else recordWide(tv, "Computed destructuring in helper widens demand to \"*\"", parsed.nodeSpan(el));
      }
    }
    return;
  }
  if (!ts.isIdentifier(param.name)) {
    recordWide(tv, `Non-identifier helper parameter cannot be statically narrowed`, parsed.nodeSpan(param));
    return;
  }
  const pName = param.name.text;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIdentifier(n) &&
      n.text === pName &&
      n !== param.name &&
      !isIdentPropertyName(n) &&
      !isIdentShadowedWithinFn(parsed, n, fn.body!, pName)
    ) {
      traceRowExprUsage(parsed, n, tv, `helper parameter "${pName}"`, recordCol, recordIncCount, recordWide, isKnownRelation);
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
  isKnownRelation: (viewName: string, propName: string) => boolean,
): void {
  const param = comp.parameters[0];
  if (!param || !comp.body) {
    recordWide(tv, `Local component cannot be statically analyzed`, parsed.nodeSpan(comp));
    return;
  }
  if (!ts.isIdentifier(param.name)) {
    recordWide(tv, `Destructured component props cannot be statically narrowed`, parsed.nodeSpan(param));
    return;
  }
  const propsIdent = param.name.text;
  const visit = (n: ts.Node): void => {
    if (
      ts.isIdentifier(n) &&
      n.text === propsIdent &&
      n !== param.name &&
      !isIdentPropertyName(n) &&
      !isIdentShadowedWithinFn(parsed, n, comp.body!, propsIdent)
    ) {
      const parent = n.parent;
      // `props.issue`
      if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === n) {
        if (parent.name.text !== propName) return;
        traceRowExprUsage(
          parsed,
          parent,
          tv,
          `component prop "${propName}"`,
          recordCol,
          recordIncCount,
          recordWide,
          isKnownRelation,
        );
        return;
      }
      // `props["issue"]` or `props[dynamicKey]`
      if (parent && ts.isElementAccessExpression(parent) && parent.expression === n) {
        const lit = getStringLiteralValue(unwrapParensAndAssertions(parent.argumentExpression));
        if (!lit) {
          recordWide(
            tv,
            `Dynamic component props access "${parsed.nodeText(parent)}" widens demand to "*"`,
            parsed.nodeSpan(parent),
          );
          return;
        }
        if (lit !== propName) return;
        traceRowExprUsage(
          parsed,
          parent,
          tv,
          `component prop "${propName}"`,
          recordCol,
          recordIncCount,
          recordWide,
          isKnownRelation,
        );
        return;
      }
      // Any other escape of `props` itself (`{ ...props }`, `<Other {...props} />`, `fn(props)`, `const p = props`)
      if (!isTruthinessOrNullCheck(n)) {
        recordWide(
          tv,
          `Component props object "${propsIdent}" escapes in "${parsed.nodeText(parent ?? n)}"`,
          parsed.nodeSpan(n),
        );
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(comp.body);
}

// ============================================================================
// Module-Qualified Cross-File Symbol Resolution (No Global Last-Wins)
// ============================================================================

function normalizeModulePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function resolveRelativeSpec(fromFile: string, specifier: string): string {
  const normFrom = normalizeModulePath(fromFile);
  const lastSlash = normFrom.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? normFrom.slice(0, lastSlash) : "";
  const isAbs = baseDir.startsWith("/");
  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(baseDir);

  let prefix = "";
  let stack: string[];
  if (driveMatch) {
    prefix = `${driveMatch[1]}/`;
    stack = driveMatch[2] ? driveMatch[2].split("/").filter(Boolean) : [];
  } else if (isAbs) {
    prefix = "/";
    stack = baseDir.slice(1).split("/").filter(Boolean);
  } else {
    stack = baseDir ? baseDir.split("/").filter(Boolean) : [];
  }

  for (const seg of specifier.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return `${prefix}${stack.join("/")}`;
}

function resolveProjectImportPath(
  fromFile: string,
  specifier: string,
  fileMapByNorm: ReadonlyMap<string, string>,
): string | undefined {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return undefined;
  const rawBase = specifier.startsWith("/")
    ? normalizeModulePath(specifier)
    : resolveRelativeSpec(fromFile, specifier);

  const candidates: string[] = [rawBase];
  const extMatch = /\.(?:[cm]?js)$/i.exec(rawBase);
  const stripped = extMatch ? rawBase.slice(0, -extMatch[0].length) : rawBase;
  for (const ext of [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]) {
    candidates.push(`${stripped}${ext}`);
    candidates.push(`${rawBase}${ext}`);
  }
  for (const idx of ["/index.ts", "/index.tsx", "/index.js", "/index.jsx"]) {
    candidates.push(`${stripped}${idx}`);
    candidates.push(`${rawBase}${idx}`);
  }

  for (const c of candidates) {
    const found = fileMapByNorm.get(c);
    if (found) return found;
  }
  return undefined;
}

interface ParsedModuleIo {
  readonly file: string;
  readonly local: DiscoveredFileSymbols;
  readonly namedExports: Map<string, string>; // exportedName -> localName
  readonly defaultExportLocal?: string;
  readonly defaultExportInlineView?: string;
  readonly reExports: Array<{ readonly exported: string; readonly imported: string; readonly specifier: string }>;
  readonly starReExports: string[];
  readonly imports: Array<{
    readonly specifier: string;
    readonly kind: "named" | "default" | "namespace";
    readonly imported: string;
    readonly local: string;
  }>;
}

function parseModuleImportsAndExports(parsed: ParsedSource, local: DiscoveredFileSymbols): ParsedModuleIo {
  const namedExports = new Map<string, string>();
  let defaultExportLocal: string | undefined;
  let defaultExportInlineView: string | undefined;
  const reExports: Array<{ readonly exported: string; readonly imported: string; readonly specifier: string }> = [];
  const starReExports: string[] = [];
  const imports: ParsedModuleIo["imports"] = [];

  for (const stmt of parsed.sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      if (stmt.importClause.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier.text;
      if (stmt.importClause.name) {
        imports.push({ specifier: spec, kind: "default", imported: "default", local: stmt.importClause.name.text });
      }
      const nb = stmt.importClause.namedBindings;
      if (nb) {
        if (ts.isNamespaceImport(nb)) {
          imports.push({ specifier: spec, kind: "namespace", imported: "*", local: nb.name.text });
        } else if (ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const imported = el.propertyName ? el.propertyName.text : el.name.text;
            imports.push({ specifier: spec, kind: "named", imported, local: el.name.text });
          }
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : undefined;
      if (!stmt.exportClause && spec) {
        starReExports.push(spec);
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const imported = el.propertyName ? el.propertyName.text : el.name.text;
          const exported = el.name.text;
          if (spec) {
            reExports.push({ exported, imported, specifier: spec });
          } else {
            namedExports.set(exported, imported);
          }
        }
      }
      continue;
    }

    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = unwrapParensAndAssertions(stmt.expression);
      if (ts.isIdentifier(expr)) {
        defaultExportLocal = expr.text;
      } else if (ts.isCallExpression(expr)) {
        const c = extractCalleeName(expr.expression);
        if (c && (c.name === "view" || c.name === "derivedView" || c.name === "derivedValue")) {
          const lit = getStringLiteralValue(expr.arguments[0]);
          if (lit) defaultExportInlineView = lit;
        }
      }
      continue;
    }

    const isExported =
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;

    const isDefault =
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          namedExports.set(decl.name.text, decl.name.text);
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      if (isDefault) defaultExportLocal = stmt.name.text;
      else namedExports.set(stmt.name.text, stmt.name.text);
    }
  }

  return {
    file: parsed.filename,
    local,
    namedExports,
    ...(defaultExportLocal ? { defaultExportLocal } : {}),
    ...(defaultExportInlineView ? { defaultExportInlineView } : {}),
    reExports,
    starReExports,
    imports,
  };
}

export interface ResolvedFileSymbolMaps {
  readonly viewNameMap: Record<string, string>;
  readonly surfaceViewMap: Record<string, Record<string, string>>;
  readonly namespaceViewMap: Record<string, Record<string, string>>;
  readonly ambiguousViewNames: Set<string>;
  readonly knownRelations: Record<string, ReadonlySet<string>>;
}

export interface ResolvedProjectSymbolMaps {
  readonly byFile: ReadonlyMap<string, ResolvedFileSymbolMaps>;
  readonly knownRelations: Readonly<Record<string, ReadonlySet<string>>>;
}

const AMBIGUOUS_SYMBOL = Symbol("uivm.ambiguous");

export function resolveProjectSymbolMaps(
  parsedFiles: readonly ParsedSource[],
  extraKnownRelations?: Readonly<Record<string, readonly string[] | ReadonlySet<string>>>,
): ResolvedProjectSymbolMaps {
  const fileMapByNorm = new Map<string, string>();
  const moduleIoByFile = new Map<string, ParsedModuleIo>();

  for (const pf of parsedFiles) {
    fileMapByNorm.set(normalizeModulePath(pf.filename), pf.filename);
    const local = discoverSymbolMapsInFile(pf);
    moduleIoByFile.set(pf.filename, parseModuleImportsAndExports(pf, local));
  }

  type ViewResolution = string | typeof AMBIGUOUS_SYMBOL | undefined;
  type SurfaceResolution = Record<string, string> | typeof AMBIGUOUS_SYMBOL | undefined;
  type FragResolution = readonly string[] | undefined;

  const resolveExportedView = (
    file: string,
    exportName: string,
    visited: Set<string>,
  ): ViewResolution => {
    const visitKey = `${file}::${exportName}`;
    if (visited.has(visitKey)) return undefined;
    visited.add(visitKey);

    const mod = moduleIoByFile.get(file);
    if (!mod) return undefined;

    if (exportName === "default") {
      if (mod.defaultExportInlineView) return mod.defaultExportInlineView;
      if (mod.defaultExportLocal) {
        if (mod.local.ambiguousLocalNames.has(mod.defaultExportLocal)) return AMBIGUOUS_SYMBOL;
        if (mod.defaultExportLocal in mod.local.viewNames) {
          return mod.local.viewNames[mod.defaultExportLocal];
        }
        // Maybe default export re-exported an imported binding
        const imp = mod.imports.find((i) => i.local === mod.defaultExportLocal);
        if (imp && imp.kind !== "namespace") {
          const target = resolveProjectImportPath(file, imp.specifier, fileMapByNorm);
          if (target) return resolveExportedView(target, imp.imported, visited);
        }
      }
      return undefined;
    }

    const localName = mod.namedExports.get(exportName);
    if (localName !== undefined) {
      if (mod.local.ambiguousLocalNames.has(localName)) return AMBIGUOUS_SYMBOL;
      if (localName in mod.local.viewNames) return mod.local.viewNames[localName];
      const imp = mod.imports.find((i) => i.local === localName);
      if (imp && imp.kind !== "namespace") {
        const target = resolveProjectImportPath(file, imp.specifier, fileMapByNorm);
        if (target) return resolveExportedView(target, imp.imported, visited);
      }
      return undefined;
    }

    for (const re of mod.reExports) {
      if (re.exported === exportName) {
        const target = resolveProjectImportPath(file, re.specifier, fileMapByNorm);
        if (target) return resolveExportedView(target, re.imported, visited);
      }
    }

    // Check `export * from "..."` — conflicting targets become AMBIGUOUS_SYMBOL!
    let found: string | undefined;
    for (const spec of mod.starReExports) {
      const target = resolveProjectImportPath(file, spec, fileMapByNorm);
      if (!target) continue;
      const res = resolveExportedView(target, exportName, new Set(visited));
      if (res === AMBIGUOUS_SYMBOL) return AMBIGUOUS_SYMBOL;
      if (typeof res === "string") {
        if (found !== undefined && found !== res) {
          return AMBIGUOUS_SYMBOL;
        }
        found = res;
      }
    }
    return found;
  };

  const resolveExportedSurface = (
    file: string,
    exportName: string,
    visited: Set<string>,
  ): SurfaceResolution => {
    const visitKey = `${file}::surf::${exportName}`;
    if (visited.has(visitKey)) return undefined;
    visited.add(visitKey);

    const mod = moduleIoByFile.get(file);
    if (!mod) return undefined;

    const localName =
      exportName === "default" ? mod.defaultExportLocal : mod.namedExports.get(exportName);
    if (localName !== undefined && mod.local.surfaceViews[localName]) {
      return resolveSurfaceAliasesInFile(file, mod.local.surfaceViews[localName]!);
    }

    for (const re of mod.reExports) {
      if (re.exported === exportName) {
        const target = resolveProjectImportPath(file, re.specifier, fileMapByNorm);
        if (target) return resolveExportedSurface(target, re.imported, visited);
      }
    }

    let found: Record<string, string> | undefined;
    for (const spec of mod.starReExports) {
      const target = resolveProjectImportPath(file, spec, fileMapByNorm);
      if (!target) continue;
      const res = resolveExportedSurface(target, exportName, new Set(visited));
      if (res === AMBIGUOUS_SYMBOL) return AMBIGUOUS_SYMBOL;
      if (res) {
        if (found) return AMBIGUOUS_SYMBOL;
        found = res;
      }
    }
    return found;
  };

  const resolveExportedFragRelations = (
    file: string,
    exportName: string,
    visited: Set<string>,
  ): FragResolution => {
    const visitKey = `${file}::frag::${exportName}`;
    if (visited.has(visitKey)) return undefined;
    visited.add(visitKey);

    const mod = moduleIoByFile.get(file);
    if (!mod) return undefined;
    const localName =
      exportName === "default" ? mod.defaultExportLocal : mod.namedExports.get(exportName);
    if (localName !== undefined && mod.local.fragmentRelations[localName]) {
      return mod.local.fragmentRelations[localName];
    }
    for (const re of mod.reExports) {
      if (re.exported === exportName) {
        const target = resolveProjectImportPath(file, re.specifier, fileMapByNorm);
        if (target) return resolveExportedFragRelations(target, re.imported, visited);
      }
    }
    for (const spec of mod.starReExports) {
      const target = resolveProjectImportPath(file, spec, fileMapByNorm);
      if (!target) continue;
      const res = resolveExportedFragRelations(target, exportName, new Set(visited));
      if (res) return res;
    }
    return undefined;
  };

  const resolveSurfaceAliasesInFile = (
    file: string,
    rawAliases: Record<string, string>,
  ): Record<string, string> => {
    const mod = moduleIoByFile.get(file);
    const out: Record<string, string> = {};
    for (const [alias, target] of Object.entries(rawAliases)) {
      if (!mod) {
        out[alias] = target;
        continue;
      }
      if (target in mod.local.viewNames) {
        out[alias] = mod.local.viewNames[target]!;
        continue;
      }
      const imp = mod.imports.find((i) => i.local === target && i.kind !== "namespace");
      if (imp) {
        const targetFile = resolveProjectImportPath(file, imp.specifier, fileMapByNorm);
        if (targetFile) {
          const resolved = resolveExportedView(targetFile, imp.imported, new Set());
          if (typeof resolved === "string") {
            out[alias] = resolved;
            continue;
          }
        }
      }
      out[alias] = target;
    }
    return out;
  };

  // Build project-wide canonical knownRelations (including cross-file fragment imports)
  const knownRelationsMutable = new Map<string, Set<string>>();
  for (const mod of moduleIoByFile.values()) {
    for (const [vName, rels] of Object.entries(mod.local.viewRelations)) {
      const set = knownRelationsMutable.get(vName) ?? new Set<string>();
      for (const r of rels) set.add(r);
      knownRelationsMutable.set(vName, set);
    }
    for (const [vName, fragRefs] of Object.entries(mod.local.viewFragmentRefs)) {
      const set = knownRelationsMutable.get(vName) ?? new Set<string>();
      for (const fragIdent of fragRefs) {
        const imp = mod.imports.find((i) => i.local === fragIdent && i.kind !== "namespace");
        if (imp) {
          const targetFile = resolveProjectImportPath(mod.file, imp.specifier, fileMapByNorm);
          if (targetFile) {
            for (const r of resolveExportedFragRelations(targetFile, imp.imported, new Set()) ?? []) {
              set.add(r);
            }
          }
        }
      }
      knownRelationsMutable.set(vName, set);
    }
  }
  if (extraKnownRelations) {
    for (const [vName, rels] of Object.entries(extraKnownRelations)) {
      const set = knownRelationsMutable.get(vName) ?? new Set<string>();
      for (const r of rels) set.add(r);
      knownRelationsMutable.set(vName, set);
    }
  }
  const knownRelations: Record<string, ReadonlySet<string>> = {};
  for (const [k, s] of knownRelationsMutable.entries()) {
    knownRelations[k] = s;
  }

  // Collect all exported view names of a module for namespace imports (`import * as ns from "./a"`)
  const collectAllExportedViews = (
    file: string,
    visited: Set<string>,
  ): { readonly views: Record<string, string>; readonly ambiguous: Set<string> } => {
    const views: Record<string, string> = {};
    const ambiguous = new Set<string>();
    if (visited.has(file)) return { views, ambiguous };
    visited.add(file);
    const mod = moduleIoByFile.get(file);
    if (!mod) return { views, ambiguous };

    const record = (expName: string, res: ViewResolution) => {
      if (res === AMBIGUOUS_SYMBOL) {
        delete views[expName];
        ambiguous.add(expName);
      } else if (typeof res === "string") {
        if (expName in views && views[expName] !== res) {
          delete views[expName];
          ambiguous.add(expName);
        } else if (!ambiguous.has(expName)) {
          views[expName] = res;
        }
      }
    };

    for (const expName of mod.namedExports.keys()) {
      record(expName, resolveExportedView(file, expName, new Set()));
    }
    for (const re of mod.reExports) {
      record(re.exported, resolveExportedView(file, re.exported, new Set()));
    }
    for (const spec of mod.starReExports) {
      const target = resolveProjectImportPath(file, spec, fileMapByNorm);
      if (!target) continue;
      const sub = collectAllExportedViews(target, new Set(visited));
      for (const a of sub.ambiguous) {
        delete views[a];
        ambiguous.add(a);
      }
      for (const [k, v] of Object.entries(sub.views)) {
        record(k, v);
      }
    }
    return { views, ambiguous };
  };

  // Resolve module-qualified symbol maps for every file
  const byFile = new Map<string, ResolvedFileSymbolMaps>();
  for (const mod of moduleIoByFile.values()) {
    const viewNameMap: Record<string, string> = { ...mod.local.viewNames };
    const surfaceViewMap: Record<string, Record<string, string>> = {};
    for (const [sName, aliases] of Object.entries(mod.local.surfaceViews)) {
      surfaceViewMap[sName] = resolveSurfaceAliasesInFile(mod.file, aliases);
    }
    const namespaceViewMap: Record<string, Record<string, string>> = {};
    const ambiguousViewNames = new Set<string>(mod.local.ambiguousLocalNames);

    for (const imp of mod.imports) {
      const targetFile = resolveProjectImportPath(mod.file, imp.specifier, fileMapByNorm);
      if (!targetFile) continue;

      if (imp.kind === "namespace") {
        const ns = collectAllExportedViews(targetFile, new Set());
        namespaceViewMap[imp.local] = ns.views;
        continue;
      }

      const resolvedView = resolveExportedView(targetFile, imp.imported, new Set());
      if (resolvedView === AMBIGUOUS_SYMBOL) {
        delete viewNameMap[imp.local];
        ambiguousViewNames.add(imp.local);
      } else if (typeof resolvedView === "string") {
        if (!(imp.local in mod.local.viewNames)) {
          viewNameMap[imp.local] = resolvedView;
        }
      }

      const resolvedSurface = resolveExportedSurface(targetFile, imp.imported, new Set());
      if (resolvedSurface && resolvedSurface !== AMBIGUOUS_SYMBOL) {
        if (!(imp.local in surfaceViewMap)) {
          surfaceViewMap[imp.local] = resolvedSurface;
        }
      }
    }

    byFile.set(mod.file, {
      viewNameMap,
      surfaceViewMap,
      namespaceViewMap,
      ambiguousViewNames,
      knownRelations,
    });
  }

  return { byFile, knownRelations };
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
 * via module-qualified import/export paths (never global last-wins).
 */
export function extractProjectFieldDemands(
  files: Readonly<Record<string, string>>,
  options?: {
    readonly parser?: ParserAdapter;
    readonly knownRelations?: Readonly<Record<string, readonly string[] | ReadonlySet<string>>>;
  },
): readonly FieldDemand[] {
  const parser = options?.parser ?? defaultParserAdapter;
  const parsedFiles: ParsedSource[] = [];

  for (const filename of Object.keys(files).sort()) {
    const code = files[filename]!;
    parsedFiles.push(parser.parse(code, filename));
  }

  const resolved = resolveProjectSymbolMaps(parsedFiles, options?.knownRelations);

  const allDemands: FieldDemand[] = [];
  for (const parsed of parsedFiles) {
    const fileMaps = resolved.byFile.get(parsed.filename);
    const analysis = extractModuleBindingsAndDemands(parsed, {
      parser,
      viewNameMap: fileMaps?.viewNameMap ?? {},
      surfaceViewMap: fileMaps?.surfaceViewMap ?? {},
      namespaceViewMap: fileMaps?.namespaceViewMap ?? {},
      ambiguousViewNames: fileMaps?.ambiguousViewNames,
      knownRelations: fileMaps?.knownRelations ?? resolved.knownRelations,
    });
    allDemands.push(...analysis.demands);
  }

  return allDemands;
}
