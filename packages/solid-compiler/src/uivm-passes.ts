/**
 * UIVM AOT Lowering Passes & Compile-Time Diagnostics (`UIVM401`–`UIVM403`):
 *
 *   1. Automatic Incremental Keyed List Lowering:
 *      Rewrites safe `<For each={list.rows()}>{(item) => ...}</For>` into
 *      `<For each={list.successKeys()}>{(_uivm_id) => { const _uivm_cell = list.row(_uivm_id); return ... }}</For>`
 *      with sound escape analysis (safely bails out if `item` escapes by identity/reference).
 *
 *   2. Automatic `h.*` Static Subtree Hoisting:
 *      Detects pure static `h.div({ class: "card" }, h.span(() => row().title))` trees in `.ts`/`.tsx`
 *      and builds a `TemplateElementIR` ready for `<template>` hoisting (or `_$ssr` in SSR mode),
 *      safely bailing out on dynamic spreads, custom elements, or opaque descriptors.
 *
 *   3. Compile-Time UIVM Diagnostics (`UIVM401`–`UIVM403`):
 *      - `UIVM401`: JSX/template reads a field not present in `knownViews[viewName]`
 *      - `UIVM402`: `useView` consumer renders list/value without checking `error()` or `<Errored>`
 *      - `UIVM403`: Top-level reactive view read outside JSX / effect / memo tracking scope
 */
import ts from "typescript";
import type { ModuleDemandAnalysis } from "./field-demand.js";
import {
  DELEGATED_EVENTS,
  DOM_PROP_MAP,
  HTML_TAGS,
  NATIVE_CAPTURE_EVENTS,
  NON_BUBBLING_EVENTS,
  SPECIAL_JSX_ATTR_NAMES,
  SVG_CASE_SENSITIVE_ATTRS,
  SVG_TAGS,
  TAG_TO_TABLE_WRAPPER,
  VOID_ELEMENTS,
  type ElementNamespace,
  type TemplateAttributeIR,
  type TemplateElementIR,
  type UiDiagnostic,
  type UiNodeIR,
} from "./ir.js";
import type { ParsedSource } from "./parser.js";

// ============================================================================
// 1. Auto Incremental Keyed List Lowering (`<For each={list.rows()}>`)
// ============================================================================

export interface KeyedListLoweringEdit {
  /** Start/end offsets of the `<For ...>...</For>` JSX element. */
  readonly forNode: ts.JsxElement;
  readonly listExprText: string;
  readonly itemParamName: string;
  readonly indexParamName?: string;
  readonly callbackNode: ts.ArrowFunction | ts.FunctionExpression;
  /** Rewritten JSX source for the `<For>` element (fed into JSX compiler). */
  readonly rewrittenForSource: string;
}

export interface KeyedListLoweringReport {
  readonly lowered: readonly KeyedListLoweringEdit[];
  readonly skipped: readonly {
    readonly listExpr: string;
    readonly reason: string;
    readonly line: number;
  }[];
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isPropertyNameOfParent(ident: ts.Identifier): boolean {
  const p = ident.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === ident) return true;
  if (ts.isPropertyAssignment(p) && p.name === ident) return true;
  if (ts.isMethodDeclaration(p) && p.name === ident) return true;
  if (ts.isBindingElement(p) && p.propertyName === ident) return true;
  if (ts.isJsxAttribute(p) && p.name === ident) return true;
  if (ts.isTypeReferenceNode(p)) return true;
  return false;
}

interface ItemEscapeCheckResult {
  readonly safe: boolean;
  readonly reason?: string;
  readonly propertyReads: readonly {
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }[];
}

/**
 * Sound escape analysis for `<For each={list.rows()}>{(item) => ...}</For>`.
 *
 * `item` is safe to lower into `_cell = list.row(_id)` ONLY IF every reference to `item`
 * inside the callback body is either:
 *   - direct property access: `item.prop` or `item?.prop` -> `_cell.value()?.prop`
 *   - static string subscript: `item["prop"]` -> `_cell.value()?.["prop"]`
 *   - truthiness / nullish check: `if (item)` / `item != null` -> `_cell.value()`
 *
 * Any escape (passing `item` to a function/component, spreading `{ ...item }` or `<Card {...item} />`,
 * dynamic subscript `item[k]`, identity comparison `item === x`, storing `{ item }` or `[item]`,
 * destructuring `const { a } = item` into a non-reactive local, or returning `item` directly)
 * causes a SAFE BAILOUT so semantics are never altered!
 */
function isAssignmentOperatorKind(kind: ts.SyntaxKind): boolean {
  return (
    kind >= ts.SyntaxKind.FirstAssignment &&
    kind <= ts.SyntaxKind.LastAssignment
  );
}

function isMutatingAccess(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isBinaryExpression(p) && p.left === node && isAssignmentOperatorKind(p.operatorToken.kind)) {
    return true;
  }
  if (
    ts.isPrefixUnaryExpression(p) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return true;
  }
  if (
    ts.isPostfixUnaryExpression(p) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return true;
  }
  if (ts.isDeleteExpression(p) && p.expression === node) {
    return true;
  }
  if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === node) {
    return true;
  }
  return false;
}

function isImmediatelyInvokedFn(fn: ts.Node): boolean {
  let cur: ts.Node = fn;
  while (cur.parent && ts.isParenthesizedExpression(cur.parent)) {
    cur = cur.parent;
  }
  return Boolean(cur.parent && ts.isCallExpression(cur.parent) && cur.parent.expression === cur);
}

function isProvenReactiveContext(
  parsed: ParsedSource,
  readNode: ts.Node,
  callback: ts.ArrowFunction | ts.FunctionExpression,
): boolean {
  let cur: ts.Node | undefined = readNode.parent;
  while (cur && cur !== callback) {
    if (ts.isJsxExpression(cur)) {
      const parent = cur.parent;
      if (parent && ts.isJsxAttribute(parent)) {
        const attrName = parsed.nodeText(parent.name);
        const isRefOrEvent =
          attrName === "ref" ||
          attrName.startsWith("on:") ||
          (attrName.length > 2 &&
            attrName.startsWith("on") &&
            attrName.charCodeAt(2) >= 65 &&
            attrName.charCodeAt(2) <= 90);
        if (!isRefOrEvent) {
          return true;
        }
      } else {
        // JSX child expression `{item.title}`
        return true;
      }
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur)) {
      if (!isImmediatelyInvokedFn(cur)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function bindingContainsIdent(pattern: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  if (ts.isObjectBindingPattern(pattern)) {
    return pattern.elements.some((e) => bindingContainsIdent(e.name, name));
  }
  if (ts.isArrayBindingPattern(pattern)) {
    return pattern.elements.some((e) => !ts.isOmittedExpression(e) && bindingContainsIdent(e.name, name));
  }
  return false;
}

function isIdentShadowedBeforeScope(
  parsed: ParsedSource,
  identNode: ts.Node,
  identName: string,
  outerScopeStart: number,
): boolean {
  const pos = identNode.getStart(parsed.sourceFile);
  let cur: ts.Node | undefined = identNode.parent;
  while (cur && cur.getStart(parsed.sourceFile) > outerScopeStart) {
    if (
      (ts.isArrowFunction(cur) ||
        ts.isFunctionExpression(cur) ||
        ts.isFunctionDeclaration(cur) ||
        ts.isMethodDeclaration(cur)) &&
      cur.parameters.some((p) => bindingContainsIdent(p.name, identName))
    ) {
      return true;
    }
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingContainsIdent(cur.variableDeclaration.name, identName)) {
      return true;
    }
    if (ts.isBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (
              bindingContainsIdent(decl.name, identName) &&
              decl.getStart(parsed.sourceFile) <= pos
            ) {
              return true;
            }
          }
        } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === identName) {
          return true;
        } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === identName) {
          return true;
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

function isLocallyDeclaredControlFlow(parsed: ParsedSource, node: ts.Node, tagName: string): boolean {
  const pos = node.getStart(parsed.sourceFile);
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur)) &&
      cur.parameters.some((p) => bindingContainsIdent(p.name, tagName))
    ) {
      return true;
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (bindingContainsIdent(decl.name, tagName) && decl.getStart(parsed.sourceFile) <= pos) {
              return true;
            }
          }
        } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === tagName) {
          return true;
        } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === tagName) {
          return true;
        } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
          const spec = stmt.moduleSpecifier.text;
          const isSolidSource =
            spec === "solid-js" ||
            spec === "solid-js/web" ||
            spec === "@doeixd/uivm" ||
            spec === "@doeixd/uivm/solid" ||
            spec === "@doeixd/uivm/dom" ||
            spec === "@doeixd/uivm-dom";
          if (!isSolidSource) {
            if (stmt.importClause.name?.text === tagName) return true;
            const nb = stmt.importClause.namedBindings;
            if (nb && ts.isNamedImports(nb) && nb.elements.some((el) => el.name.text === tagName)) {
              return true;
            }
            if (nb && ts.isNamespaceImport(nb) && nb.name.text === tagName) return true;
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

function analyzeForItemSafety(
  parsed: ParsedSource,
  callback: ts.ArrowFunction | ts.FunctionExpression,
  itemParam: ts.Identifier,
  cellVarName: string,
): ItemEscapeCheckResult {
  const itemName = itemParam.text;
  const edits: Array<{ readonly start: number; readonly end: number; readonly replacement: string }> = [];
  let unsafeReason: string | undefined;

  const isShadowed = (node: ts.Node): boolean => {
    let cur: ts.Node | undefined = node.parent;
    while (cur && cur !== callback) {
      if (
        (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur)) &&
        cur.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === itemName)
      ) {
        return true;
      }
      if (ts.isBlock(cur)) {
        for (const stmt of cur.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === itemName) {
                if (decl.getStart(parsed.sourceFile) <= node.getStart(parsed.sourceFile)) {
                  return true;
                }
              }
            }
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  const visit = (node: ts.Node): void => {
    if (unsafeReason) return;

    if (
      ts.isIdentifier(node) &&
      node.text === itemName &&
      node !== itemParam &&
      !isPropertyNameOfParent(node) &&
      !isShadowed(node)
    ) {
      const parent = node.parent;
      if (!parent) {
        unsafeReason = `Identifier "${itemName}" escapes`;
        return;
      }

      // Reject reassignment / mutation of `item` itself
      if (isMutatingAccess(node)) {
        unsafeReason = `Mutation/reassignment of "${itemName}" prevents keyed lowering`;
        return;
      }

      // Case 1: `item.prop` or `item?.prop`
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        if (isMutatingAccess(parent)) {
          unsafeReason = `Mutation of "${itemName}.${parent.name.text}" prevents keyed lowering`;
          return;
        }
        if (!isProvenReactiveContext(parsed, parent, callback)) {
          unsafeReason = `Eager read "${itemName}.${parent.name.text}" outside reactive JSX/callback context prevents keyed lowering`;
          return;
        }
        edits.push({
          start: parent.getStart(parsed.sourceFile),
          end: parent.getEnd(),
          replacement: `${cellVarName}.value()?.${parent.name.text}`,
        });
        return;
      }

      // Case 2: `item["prop"]` (static string literal subscript)
      if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        if (isMutatingAccess(parent)) {
          unsafeReason = `Mutation of "${parsed.nodeText(parent)}" prevents keyed lowering`;
          return;
        }
        const arg = unwrapExpr(parent.argumentExpression);
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          if (!isProvenReactiveContext(parsed, parent, callback)) {
            unsafeReason = `Eager read "${parsed.nodeText(parent)}" outside reactive JSX/callback context prevents keyed lowering`;
            return;
          }
          edits.push({
            start: parent.getStart(parsed.sourceFile),
            end: parent.getEnd(),
            replacement: `${cellVarName}.value()?.[${JSON.stringify(arg.text)}]`,
          });
          return;
        }
        unsafeReason = `Dynamic subscript "${parsed.nodeText(parent)}" prevents keyed lowering`;
        return;
      }

      // Case 3: Safe nullish/truthiness check (`!item`, `item ? ... : ...`) ONLY inside proven reactive context
      if (
        (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) ||
        (ts.isConditionalExpression(parent) && parent.condition === node)
      ) {
        if (!isProvenReactiveContext(parsed, parent, callback)) {
          unsafeReason = `Eager control-flow read of "${itemName}" outside reactive JSX/callback context prevents keyed lowering`;
          return;
        }
        edits.push({
          start: node.getStart(parsed.sourceFile),
          end: node.getEnd(),
          replacement: `${cellVarName}.value()`,
        });
        return;
      }

      // Any other usage: spread, function argument, prop value, identity comparison, destructuring, eager `if (item)`, etc.
      unsafeReason = `Row "${itemName}" escapes by reference in "${parsed.nodeText(parent)}"`;
      return;
    }

    ts.forEachChild(node, visit);
  };

  visit(callback.body);

  if (unsafeReason) {
    return { safe: false, reason: unsafeReason, propertyReads: [] };
  }
  return { safe: true, propertyReads: edits };
}

/**
 * Find all `<For each={list.rows()}>{(item) => ...}</For>` elements backed by a
 * UIVM `useView` handle and prepare safe incremental keyed lowering edits.
 */
export function findIncrementalKeyedListLowerings(
  parsed: ParsedSource,
  demandAnalysis: ModuleDemandAnalysis,
): KeyedListLoweringReport {
  const lowered: KeyedListLoweringEdit[] = [];
  const skipped: Array<{ readonly listExpr: string; readonly reason: string; readonly line: number }> = [];
  let counter = 0;

  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) {
      const tagName = parsed.nodeText(node.openingElement.tagName);
      if (tagName === "For" && !isLocallyDeclaredControlFlow(parsed, node, "For")) {
        let eachAttr: ts.JsxAttribute | undefined;
        let hasCustomKeyed = false;
        for (const attr of node.openingElement.attributes.properties) {
          if (ts.isJsxAttribute(attr)) {
            const name = parsed.nodeText(attr.name);
            if (name === "each") eachAttr = attr;
            if (name === "keyed") hasCustomKeyed = true;
          }
        }

        if (
          eachAttr &&
          !hasCustomKeyed &&
          eachAttr.initializer &&
          ts.isJsxExpression(eachAttr.initializer) &&
          eachAttr.initializer.expression
        ) {
          const eachExpr = unwrapExpr(eachAttr.initializer.expression);
          if (
            ts.isCallExpression(eachExpr) &&
            eachExpr.arguments.length === 0 &&
            ts.isPropertyAccessExpression(eachExpr.expression) &&
            (eachExpr.expression.name.text === "rows" || eachExpr.expression.name.text === "values")
          ) {
            const recv = unwrapExpr(eachExpr.expression.expression);
            const recvText = parsed.nodeText(recv);
            const recvPos = recv.getStart(parsed.sourceFile);
            let isKnownViewHandle = false;
            if (ts.isIdentifier(recv)) {
              // Lexical scope check: find innermost binding enclosing `recv` and ensure not shadowed!
              let bestBinding: (typeof demandAnalysis.bindings)[number] | undefined;
              let bestLen = Infinity;
              for (const b of demandAnalysis.bindings) {
                if (
                  (b.kind === "useView" || b.kind === "mount") &&
                  b.variableName === recv.text &&
                  recvPos >= b.scopeNodeStart &&
                  recvPos <= b.scopeNodeEnd
                ) {
                  const len = b.scopeNodeEnd - b.scopeNodeStart;
                  if (len < bestLen) {
                    bestBinding = b;
                    bestLen = len;
                  }
                }
              }
              if (
                bestBinding &&
                !isIdentShadowedBeforeScope(parsed, recv, recv.text, bestBinding.scopeNodeStart)
              ) {
                isKnownViewHandle = true;
              }
            } else if (ts.isPropertyAccessExpression(recv)) {
              let rootExpr: ts.Expression = recv;
              while (ts.isPropertyAccessExpression(rootExpr)) {
                rootExpr = unwrapExpr(rootExpr.expression);
              }
              if (ts.isIdentifier(rootExpr)) {
                const rootName = rootExpr.text;
                let bestSurface: (typeof demandAnalysis.bindings)[number] | undefined;
                let bestLen = Infinity;
                for (const b of demandAnalysis.bindings) {
                  if (
                    (b.kind === "useSurface" || b.kind === "defineSurface") &&
                    b.variableName === rootName &&
                    recvPos >= b.scopeNodeStart &&
                    recvPos <= b.scopeNodeEnd
                  ) {
                    const len = b.scopeNodeEnd - b.scopeNodeStart;
                    if (len < bestLen) {
                      bestSurface = b;
                      bestLen = len;
                    }
                  }
                }
                if (
                  bestSurface &&
                  !isIdentShadowedBeforeScope(parsed, rootExpr, rootName, bestSurface.scopeNodeStart)
                ) {
                  isKnownViewHandle = true;
                }
              }
            }

            if (isKnownViewHandle) {
              // Find the child render callback
              let renderCb: ts.ArrowFunction | ts.FunctionExpression | undefined;
              let renderExprNode: ts.JsxExpression | undefined;
              for (const ch of node.children) {
                if (ts.isJsxExpression(ch) && ch.expression) {
                  const candidate = unwrapExpr(ch.expression);
                  if (ts.isArrowFunction(candidate) || ts.isFunctionExpression(candidate)) {
                    renderCb = candidate;
                    renderExprNode = ch;
                    break;
                  }
                }
              }

              if (renderCb && renderExprNode && renderCb.parameters.length >= 1) {
                const p0 = renderCb.parameters[0]!;
                const line = parsed.nodeSpan(node).line;
                if (!ts.isIdentifier(p0.name)) {
                  skipped.push({
                    listExpr: parsed.nodeText(eachExpr),
                    reason: "Destructured item parameter cannot be lazily lowered into row cell",
                    line,
                  });
                } else {
                  const idSuffix = counter++;
                  const idParam = `_uivm_id${idSuffix === 0 ? "" : idSuffix}`;
                  const cellVar = `_uivm_cell${idSuffix === 0 ? "" : idSuffix}`;
                  const safety = analyzeForItemSafety(parsed, renderCb, p0.name, cellVar);
                  if (!safety.safe) {
                    skipped.push({
                      listExpr: parsed.nodeText(eachExpr),
                      reason: safety.reason ?? "Item escapes by reference",
                      line,
                    });
                  } else {
                    // Build rewritten `<For>` source cleanly using byte-exact replacement inside the `<For>` span
                    const forStart = node.getStart(parsed.sourceFile);
                    const forEnd = node.getEnd();
                    const eachExprStart = eachExpr.getStart(parsed.sourceFile);
                    const eachExprEnd = eachExpr.getEnd();

                    const indexParam = renderCb.parameters[1]
                      ? parsed.nodeText(renderCb.parameters[1])
                      : undefined;
                    const newParams = indexParam ? `(${idParam}, ${indexParam})` : `(${idParam})`;

                    // Rewrite callback body with cell reads
                    const bodyStart = renderCb.body.getStart(parsed.sourceFile);
                    const bodyEnd = renderCb.body.getEnd();
                    const sortedEdits = [...safety.propertyReads].sort((a, b) => a.start - b.start);
                    let rewrittenBody = "";
                    let cursor = bodyStart;
                    for (const ed of sortedEdits) {
                      rewrittenBody += parsed.code.slice(cursor, ed.start) + ed.replacement;
                      cursor = ed.end;
                    }
                    rewrittenBody += parsed.code.slice(cursor, bodyEnd);

                    let newCbSource: string;
                    if (ts.isBlock(renderCb.body)) {
                      // Inject `const _uivm_cell = list.row(_uivm_id);` right after `{`
                      const inner = rewrittenBody.slice(1);
                      newCbSource = `${newParams} => { const ${cellVar} = ${recvText}.row(${idParam});${inner}`;
                    } else {
                      newCbSource = `${newParams} => { const ${cellVar} = ${recvText}.row(${idParam}); return ${rewrittenBody}; }`;
                    }

                    const cbStart = renderCb.getStart(parsed.sourceFile);
                    const cbEnd = renderCb.getEnd();

                    const rewrittenForSource =
                      parsed.code.slice(forStart, eachExprStart) +
                      `${recvText}.successKeys()` +
                      parsed.code.slice(eachExprEnd, cbStart) +
                      newCbSource +
                      parsed.code.slice(cbEnd, forEnd);

                    lowered.push({
                      forNode: node,
                      listExprText: recvText,
                      itemParamName: p0.name.text,
                      ...(indexParam ? { indexParamName: indexParam } : {}),
                      callbackNode: renderCb,
                      rewrittenForSource,
                    });
                    // Do not descend inside this <For> again here; nested <For>s can be lowered on re-parse if needed
                    return;
                  }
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
  return { lowered, skipped };
}

// ============================================================================
// 2. AOT `h.*` Static Subtree Hoisting
// ============================================================================

const H_RESERVED_HELPERS = new Set([
  "for",
  "show",
  "switch",
  "match",
  "matchEntry",
  "matchOne",
  "template",
  "component",
  "portal",
  "loading",
  "errored",
  "fragment",
  "text",
  "attr",
  "prop",
  "on",
  "ref",
  "class",
  "style",
  "bind",
  "repeat",
  "keyed",
  "suspense",
]);

function isPlainHtmlOrSvgTag(name: string): boolean {
  if (!name || H_RESERVED_HELPERS.has(name)) return false;
  if (name.includes("-")) return false; // bail out on custom elements
  return HTML_TAGS.has(name) || SVG_TAGS.has(name);
}

const ALLOWED_UIVM_H_SOURCES = new Set([
  "@doeixd/uivm/dom",
  "@doeixd/uivm-dom",
  "@doeixd/uivm",
]);

function resolveUivmHBindingNames(
  parsed: ParsedSource,
  runtimeImport?: string,
): { readonly allowedNames: ReadonlySet<string>; readonly hasExplicitImportOrDeclForH: boolean } {
  const allowedSources = new Set(ALLOWED_UIVM_H_SOURCES);
  if (runtimeImport) allowedSources.add(runtimeImport);

  const allowedNames = new Set<string>();
  let hasExplicitImportOrDeclForH = false;

  for (const stmt of parsed.sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const spec = stmt.moduleSpecifier.text;
      if (stmt.importClause.name?.text === "h") {
        hasExplicitImportOrDeclForH = true;
      }
      const nb = stmt.importClause.namedBindings;
      if (nb && ts.isNamespaceImport(nb) && nb.name.text === "h") {
        hasExplicitImportOrDeclForH = true;
      }
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          const imported = el.propertyName ? el.propertyName.text : el.name.text;
          const local = el.name.text;
          if (local === "h") hasExplicitImportOrDeclForH = true;
          if (imported === "h" && allowedSources.has(spec)) {
            allowedNames.add(local);
          }
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (bindingContainsIdent(decl.name, "h")) {
          hasExplicitImportOrDeclForH = true;
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === "h") {
      hasExplicitImportOrDeclForH = true;
    } else if (ts.isClassDeclaration(stmt) && stmt.name?.text === "h") {
      hasExplicitImportOrDeclForH = true;
    }
  }

  // If `h` is completely unbound in the file (no import and no top-level declaration),
  // allow ambient `h` for valid HTML/SVG tags unless locally shadowed at the call site.
  if (!hasExplicitImportOrDeclForH) {
    allowedNames.add("h");
  }

  return { allowedNames, hasExplicitImportOrDeclForH };
}

function isIdentShadowedAtNode(parsed: ParsedSource, node: ts.Node, name: string): boolean {
  const pos = node.getStart(parsed.sourceFile);
  let cur: ts.Node | undefined = node.parent;
  while (cur && !ts.isSourceFile(cur)) {
    if (
      (ts.isArrowFunction(cur) ||
        ts.isFunctionExpression(cur) ||
        ts.isFunctionDeclaration(cur) ||
        ts.isMethodDeclaration(cur)) &&
      cur.parameters.some((p) => bindingContainsIdent(p.name, name))
    ) {
      return true;
    }
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingContainsIdent(cur.variableDeclaration.name, name)) {
      return true;
    }
    if (ts.isBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (bindingContainsIdent(decl.name, name) && decl.getStart(parsed.sourceFile) <= pos) {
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

function subtreeContainsJsx(node: ts.Node): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function getPropKey(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function isStaticLiteral(expr: ts.Expression): { readonly ok: true; readonly value: string | boolean } | { readonly ok: false } {
  const clean = unwrapExpr(expr);
  if (ts.isStringLiteral(clean) || ts.isNoSubstitutionTemplateLiteral(clean)) {
    return { ok: true, value: clean.text };
  }
  if (ts.isNumericLiteral(clean)) {
    return { ok: true, value: clean.text };
  }
  if (clean.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (clean.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  return { ok: false };
}

function unwrapZeroArgAccessorBody(parsed: ParsedSource, expr: ts.Expression): { readonly exprText: string; readonly reactive: boolean } | undefined {
  const clean = unwrapExpr(expr);
  if (
    ts.isArrowFunction(clean) &&
    clean.parameters.length === 0 &&
    !ts.isBlock(clean.body)
  ) {
    return { exprText: parsed.nodeText(clean.body), reactive: true };
  }
  if (
    ts.isArrowFunction(clean) &&
    clean.parameters.length === 0 &&
    ts.isBlock(clean.body)
  ) {
    return { exprText: `(${parsed.nodeText(clean)})()`, reactive: true };
  }
  return undefined;
}

function normalizeAttrName(key: string, ns: ElementNamespace): string {
  if (key.startsWith("data-") || key.startsWith("aria-")) return key;
  if (ns === "svg" && SVG_CASE_SENSITIVE_ATTRS.has(key)) return key;
  return SPECIAL_JSX_ATTR_NAMES[key] ?? key;
}

/**
 * Attempts to convert an `h.<tag>(attrs?, ...children)` CallExpression into a
 * pure `TemplateElementIR` subtree. Returns `null` (safe bailout) if any part
 * contains dynamic spreads, custom elements, opaque descriptors, or unsupported calls.
 */
export function tryLowerHCallToIR(
  parsed: ParsedSource,
  call: ts.CallExpression,
  parentNs: ElementNamespace = "html",
  allowedHNames?: ReadonlySet<string>,
): TemplateElementIR | null {
  const callee = unwrapExpr(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return null;
  const obj = unwrapExpr(callee.expression);
  if (!ts.isIdentifier(obj)) return null;

  const hNames = allowedHNames ?? resolveUivmHBindingNames(parsed).allowedNames;
  if (!hNames.has(obj.text)) return null;
  if (isIdentShadowedAtNode(parsed, obj, obj.text)) return null;

  // Bail out cleanly if any argument contains JSX (prevent overlapping h.*/JSX transforms)
  for (const arg of call.arguments) {
    if (subtreeContainsJsx(arg)) return null;
  }

  const tag = callee.name.text;
  if (!isPlainHtmlOrSvgTag(tag)) return null;

  const namespace: ElementNamespace =
    tag === "svg" || (parentNs === "svg" && tag !== "foreignObject") || SVG_TAGS.has(tag)
      ? "svg"
      : "html";
  const isVoid = namespace === "html" && VOID_ELEMENTS.has(tag);
  const tableWrapper = namespace === "html" ? TAG_TO_TABLE_WRAPPER[tag] : undefined;

  const attributes: TemplateAttributeIR[] = [];
  const children: UiNodeIR[] = [];

  let childArgStart = 0;
  const firstArg = call.arguments[0];

  if (firstArg) {
    if (ts.isSpreadElement(firstArg)) return null; // bail out on spread args
    const cleanFirst = unwrapExpr(firstArg);

    if (ts.isObjectLiteralExpression(cleanFirst)) {
      // Plain props object: `h.div({ class: "card", onClick: fn }, ...children)`
      childArgStart = 1;
      for (const prop of cleanFirst.properties) {
        // Bail out on dynamic spreads `{ ...props }` or shorthand methods/accessors
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) {
          return null;
        }
        const key = ts.isShorthandPropertyAssignment(prop)
          ? prop.name.text
          : getPropKey(prop.name);
        if (!key) return null;
        if (
          key === "attrs" ||
          key === "bind" ||
          key === "innerHTML" ||
          key === "outerHTML" ||
          key === "dangerouslySetInnerHTML" ||
          key === "children"
        ) {
          return null; // bail out on opaque descriptor bundles / special props
        }

        const valExpr = ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer;
        const propSpan = parsed.nodeSpan(prop);
        const lit = isStaticLiteral(valExpr);
        const accessor = unwrapZeroArgAccessorBody(parsed, valExpr);

        if (key === "ref") {
          attributes.push({
            kind: "ref",
            expression: parsed.nodeText(valExpr),
            span: propSpan,
          });
        } else if (key.length > 2 && key.startsWith("on") && key.charCodeAt(2) >= 65 && key.charCodeAt(2) <= 90) {
          const evLower = key.slice(2).toLowerCase();
          const isCapture =
            key.endsWith("Capture") &&
            key.length > "onCapture".length &&
            !NATIVE_CAPTURE_EVENTS.has(evLower);
          const rawEvLower = isCapture ? key.slice(2, -"Capture".length).toLowerCase() : evLower;
          const evName = rawEvLower === "doubleclick" ? "dblclick" : rawEvLower;
          const delegated =
            !isCapture && DELEGATED_EVENTS.has(evName) && !NON_BUBBLING_EVENTS.has(evName);
          attributes.push({
            kind: "event",
            eventName: evName,
            expression: parsed.nodeText(valExpr),
            delegated,
            custom: false,
            ...(isCapture ? { capture: true } : {}),
            span: propSpan,
          });
        } else if (key === "class" || key === "className") {
          if (lit.ok && typeof lit.value === "string") {
            attributes.push({ kind: "static-attr", name: "class", value: lit.value, span: propSpan });
          } else {
            attributes.push({
              kind: "class",
              expression: accessor ? accessor.exprText : parsed.nodeText(valExpr),
              reactive: Boolean(accessor),
              isClassList: false,
              span: propSpan,
            });
          }
        } else if (key === "classList") {
          attributes.push({
            kind: "class",
            expression: accessor ? accessor.exprText : parsed.nodeText(valExpr),
            reactive: Boolean(accessor),
            isClassList: true,
            span: propSpan,
          });
        } else if (key === "style") {
          if (lit.ok && typeof lit.value === "string") {
            attributes.push({ kind: "static-attr", name: "style", value: lit.value, span: propSpan });
          } else {
            attributes.push({
              kind: "style",
              expression: accessor ? accessor.exprText : parsed.nodeText(valExpr),
              reactive: Boolean(accessor),
              span: propSpan,
            });
          }
        } else if (key in DOM_PROP_MAP) {
          attributes.push({
            kind: "prop",
            name: DOM_PROP_MAP[key]!,
            expression: accessor ? accessor.exprText : parsed.nodeText(valExpr),
            reactive: Boolean(accessor),
            span: propSpan,
          });
        } else {
          const attrName = normalizeAttrName(key, namespace);
          if (lit.ok) {
            attributes.push({ kind: "static-attr", name: attrName, value: lit.value, span: propSpan });
          } else {
            attributes.push({
              kind: "dynamic-attr",
              name: attrName,
              expression: accessor ? accessor.exprText : parsed.nodeText(valExpr),
              reactive: Boolean(accessor),
              span: propSpan,
            });
          }
        }
      }
    } else if (ts.isArrayLiteralExpression(cleanFirst)) {
      // Only allow empty descriptor array `h.div([], [...])`; bail out on opaque descriptor arrays!
      if (cleanFirst.elements.length > 0) {
        return null;
      }
      childArgStart = 1;
    } else if (
      cleanFirst.kind === ts.SyntaxKind.NullKeyword ||
      cleanFirst.kind === ts.SyntaxKind.UndefinedKeyword
    ) {
      childArgStart = 1;
    } else if (ts.isIdentifier(cleanFirst)) {
      // An identifier as first argument could be an opaque attrs variable OR a child — bail out safely!
      return null;
    }
  }

  const pushChildExpr = (rawChild: ts.Expression): boolean => {
    if (ts.isSpreadElement(rawChild)) return false;
    const child = unwrapExpr(rawChild);
    const span = parsed.nodeSpan(child);

    // Array of children: `h.div({}, [child1, child2])`
    if (ts.isArrayLiteralExpression(child)) {
      for (const el of child.elements) {
        if (!pushChildExpr(el)) return false;
      }
      return true;
    }

    // String/number literal -> static text
    if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) {
      children.push({ kind: "text", value: child.text, span });
      return true;
    }
    if (ts.isNumericLiteral(child)) {
      children.push({ kind: "text", value: child.text, span });
      return true;
    }

    // Nested `h.text(expr)` or nested `h.<tag>(...)`
    if (ts.isCallExpression(child)) {
      const cCallee = unwrapExpr(child.expression);
      if (
        ts.isPropertyAccessExpression(cCallee) &&
        ts.isIdentifier(unwrapExpr(cCallee.expression)) &&
        hNames.has((unwrapExpr(cCallee.expression) as ts.Identifier).text) &&
        !isIdentShadowedAtNode(parsed, unwrapExpr(cCallee.expression), (unwrapExpr(cCallee.expression) as ts.Identifier).text)
      ) {
        if (cCallee.name.text === "text" && child.arguments.length === 1) {
          const arg = child.arguments[0]!;
          const lit = isStaticLiteral(arg);
          if (lit.ok && typeof lit.value === "string") {
            children.push({ kind: "text", value: lit.value, span });
            return true;
          }
          const acc = unwrapZeroArgAccessorBody(parsed, arg);
          children.push({
            kind: "expression",
            code: acc ? acc.exprText : parsed.nodeText(arg),
            reactive: Boolean(acc),
            span,
          });
          return true;
        }
        const nested = tryLowerHCallToIR(parsed, child, namespace, hNames);
        if (nested) {
          children.push(nested);
          return true;
        }
        // Nested `h.for` / `h.show` / opaque `h.*`: keep as dynamic child expression!
        children.push({
          kind: "expression",
          code: parsed.nodeText(child),
          reactive: false,
          span,
        });
        return true;
      }
    }

    // Reactive zero-arg accessor `() => row().title`
    const acc = unwrapZeroArgAccessorBody(parsed, child);
    if (acc) {
      children.push({
        kind: "expression",
        code: acc.exprText,
        reactive: true,
        span,
      });
      return true;
    }

    // Generic expression child
    children.push({
      kind: "expression",
      code: parsed.nodeText(child),
      reactive: false,
      span,
    });
    return true;
  };

  for (let i = childArgStart; i < call.arguments.length; i++) {
    const arg = call.arguments[i]!;
    if (!pushChildExpr(arg)) return null;
  }

  return {
    kind: "element",
    tag,
    namespace,
    isCustomElement: false,
    isVoid,
    ...(tableWrapper ? { tableWrapper } : {}),
    attributes,
    children,
    span: parsed.nodeSpan(call),
  };
}

export interface HoistableHCall {
  readonly call: ts.CallExpression;
  readonly ir: TemplateElementIR;
}

/**
 * Finds all top-level (non-nested within another hoistable `h.*`) hoistable `h.*`
 * static subtrees in a parsed module.
 */
export function findHoistableHSubtrees(
  parsed: ParsedSource,
  runtimeImport?: string,
): readonly HoistableHCall[] {
  const results: HoistableHCall[] = [];
  const { allowedNames } = resolveUivmHBindingNames(parsed, runtimeImport);
  if (allowedNames.size === 0) return results;

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const ir = tryLowerHCallToIR(parsed, node, "html", allowedNames);
      if (ir) {
        results.push({ call: node, ir });
        // Do not descend into children of this hoisted root — they are already inside `ir`!
        return;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(parsed.sourceFile);
  return results;
}

// ============================================================================
// 3. Compile-Time UIVM Diagnostics (`UIVM401`–`UIVM403`)
// ============================================================================

const TRACKED_SCOPE_CALLEES = new Set([
  "createEffect",
  "createRenderEffect",
  "createMemo",
  "createComputed",
  "createResource",
  "createReaction",
  "createTrackedEffect",
  "untrack",
  "onMount",
  "onCleanup",
]);

function isInsideTrackedOrDeferredScope(node: ts.Node, scopeStart: number): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur.getStart() >= scopeStart) {
    // Inside JSX expression `{list.rows()}` or JSX attribute `each={list.rows()}`
    if (ts.isJsxExpression(cur)) return true;

    // Inside a nested function/arrow callback (inside the component scope)
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      // Only counts as nested if this arrow is strictly inside the binding's enclosing scope
      if (cur.getStart() > scopeStart) return true;
    }

    // Inside `createEffect(...)`, `createMemo(...)`, `untrack(...)`, etc.
    if (ts.isCallExpression(cur)) {
      const callee = unwrapExpr(cur.expression);
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name && TRACKED_SCOPE_CALLEES.has(name)) return true;
    }

    cur = cur.parent;
  }
  return false;
}

function hasErrorHandlingInScope(
  parsed: ParsedSource,
  varName: string,
  scopeStart: number,
  scopeEnd: number,
): boolean {
  let handled = false;
  const visit = (node: ts.Node): void => {
    if (handled) return;
    const start = node.getStart(parsed.sourceFile);
    if (node.getEnd() < scopeStart || start > scopeEnd) return;

    // `<Errored>` boundary anywhere in this component/file enclosing or inside the scope
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (parsed.nodeText(node.tagName) === "Errored") {
        handled = true;
        return;
      }
    }

    // `list.error()`, `list.status()`, `list.result()`, `list.entry()`
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === varName &&
      (node.name.text === "error" ||
        node.name.text === "status" ||
        node.name.text === "result" ||
        node.name.text === "entry")
    ) {
      handled = true;
      return;
    }

    // `h.matchEntry(list, ...)` or `h.matchOne(list, ...)`
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === "matchEntry" || callee.name.text === "matchOne")
      ) {
        handled = true;
        return;
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  return handled;
}

function hasEnclosingErroredInFile(parsed: ParsedSource, componentName: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(node)) {
      if (parsed.nodeText(node.openingElement.tagName) === "Errored") {
        if (parsed.nodeText(node).includes(`<${componentName}`)) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed.sourceFile);
  return found;
}

export interface CollectUiDiagnosticsOptions {
  readonly knownViews?: Readonly<Record<string, readonly string[]>>;
}

export function collectUivmDiagnostics(
  parsed: ParsedSource,
  analysis: ModuleDemandAnalysis,
  options?: CollectUiDiagnosticsOptions,
): readonly UiDiagnostic[] {
  const diagnostics: UiDiagnostic[] = [];

  // UIVM401: Unknown field read on known view
  if (options?.knownViews) {
    const seen401 = new Set<string>();
    for (const read of analysis.rowReads) {
      const allowed = options.knownViews[read.viewName];
      if (!allowed) continue;
      if (!allowed.includes(read.field)) {
        const key = `${read.viewName}:${read.field}:${read.span.line}:${read.span.column}`;
        if (seen401.has(key)) continue;
        seen401.add(key);
        diagnostics.push({
          code: "UIVM401",
          severity: "error",
          message: `Field "${read.field}" is not selected by view "${read.viewName}".`,
          sourceSpan: {
            file: read.span.file,
            line: read.span.line,
            column: read.span.column,
          },
          suggestedAction:
            allowed.length > 0
              ? `Use one of the view's available fields (${allowed.join(", ")}) or add "${read.field}" to "${read.viewName}".`
              : `Add "${read.field}" to view "${read.viewName}".`,
          evidence: {
            viewName: read.viewName,
            field: read.field,
            knownFields: allowed,
          },
        });
      }
    }
  }

  // UIVM402: `useView` consumer renders list/value without checking `error()` or enclosing `<Errored>`
  for (const binding of analysis.bindings) {
    if (binding.kind !== "useView") continue;
    const rendersData = analysis.viewCallSites.some(
      (c) =>
        c.variableName === binding.variableName &&
        (c.method === "rows" ||
          c.method === "values" ||
          c.method === "value" ||
          c.method === "successKeys" ||
          c.method === "entries") &&
        c.span.start >= binding.scopeNodeStart &&
        c.span.end <= binding.scopeNodeEnd,
    );
    if (!rendersData) continue;

    // Find enclosing function name to check if wrapped in `<Errored>` in this file
    let compName = "";
    const findComp = (n: ts.Node): void => {
      if (compName) return;
      if (
        ts.isFunctionDeclaration(n) &&
        n.name &&
        n.getStart(parsed.sourceFile) <= binding.scopeNodeStart &&
        n.getEnd() >= binding.scopeNodeEnd
      ) {
        compName = n.name.text;
        return;
      }
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        n.getStart(parsed.sourceFile) <= binding.scopeNodeStart &&
        n.getEnd() >= binding.scopeNodeEnd
      ) {
        compName = n.name.text;
        return;
      }
      ts.forEachChild(n, findComp);
    };
    findComp(parsed.sourceFile);

    const hasHandling =
      hasErrorHandlingInScope(
        parsed,
        binding.variableName,
        binding.scopeNodeStart,
        binding.scopeNodeEnd,
      ) || (compName ? hasEnclosingErroredInFile(parsed, compName) : false);

    if (!hasHandling) {
      diagnostics.push({
        code: "UIVM402",
        severity: "info",
        message: `View consumer "${binding.variableName}" (${binding.viewName}) renders data without checking \`${binding.variableName}.error()\` or an enclosing \`<Errored>\` boundary.`,
        sourceSpan: {
          file: binding.span.file,
          line: binding.span.line,
          column: binding.span.column,
        },
        suggestedAction: `Check \`${binding.variableName}.error()\` (e.g. via \`<Show when={${binding.variableName}.error()}>\`) or wrap this component in \`<Errored fallback={...}>\`.`,
        evidence: {
          variableName: binding.variableName,
          viewName: binding.viewName,
        },
      });
    }
  }

  // UIVM403: Top-level reactive view read outside JSX / effect / memo tracking scope
  const scopedBindings = analysis.bindings.filter(
    (b) => b.kind === "useView" || b.kind === "mount" || b.kind === "rowCell",
  );

  const seen403 = new Set<string>();
  for (const call of analysis.viewCallSites) {
    // Match innermost enclosing binding lexically instead of file-wide name map
    let scope: { start: number; end: number } | undefined;
    let bestLen = Infinity;
    for (const b of scopedBindings) {
      if (
        b.variableName === call.variableName &&
        call.span.start >= b.scopeNodeStart &&
        call.span.end <= b.scopeNodeEnd
      ) {
        const len = b.scopeNodeEnd - b.scopeNodeStart;
        if (len < bestLen) {
          scope = { start: b.scopeNodeStart, end: b.scopeNodeEnd };
          bestLen = len;
        }
      }
    }
    if (!scope) continue;
    if (isInsideTrackedOrDeferredScope(call.node, scope.start)) continue;

    const key = `${call.variableName}.${call.method}:${call.span.line}:${call.span.column}`;
    if (seen403.has(key)) continue;
    seen403.add(key);

    diagnostics.push({
      code: "UIVM403",
      severity: "warn",
      message: `Reactive view read \`${call.variableName}.${call.method}()\` occurs at top level outside a JSX expression, \`createEffect\`, or \`createMemo\` tracking scope.`,
      sourceSpan: {
        file: call.span.file,
        line: call.span.line,
        column: call.span.column,
      },
      suggestedAction: `Move \`${call.variableName}.${call.method}()\` inside a JSX expression, \`createMemo(() => ...)\`, \`createEffect(() => ...)\`, or wrap with \`untrack(() => ...)\` if a one-time snapshot is intentional.`,
      evidence: {
        variableName: call.variableName,
        viewName: call.viewName,
        method: call.method,
      },
    });
  }

  return diagnostics;
}
