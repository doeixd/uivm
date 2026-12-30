/**
 * Thin parser abstraction (`ParserAdapter`) + pure-JS TypeScript implementation
 * (`ts.createSourceFile`) with byte-exact spans and 1-indexed line/column helpers.
 * Zero native binaries.
 */
import ts from "typescript";
import type { SourceSpan } from "@doeixd/uivm-planner/compiler";

export interface SpanInfo extends SourceSpan {
  readonly start: number;
  readonly end: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface ParsedSource {
  readonly filename: string;
  readonly code: string;
  readonly scriptKind: ts.ScriptKind;
  readonly sourceFile: ts.SourceFile;
  readonly lineStarts: readonly number[];
  positionToLineCol(pos: number): { readonly line: number; readonly column: number };
  nodeSpan(node: ts.Node): SpanInfo;
  nodeText(node: ts.Node): string;
}

export interface ParserAdapter {
  readonly name: string;
  parse(code: string, filename: string): ParsedSource;
}

export function inferScriptKind(filename: string): ts.ScriptKind {
  const clean = (filename.split(/[?#]/, 1)[0] ?? filename).toLowerCase();
  if (clean.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (clean.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (clean.endsWith(".ts") || clean.endsWith(".mts") || clean.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  if (clean.endsWith(".js") || clean.endsWith(".mjs") || clean.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TSX;
}

export function computeLineStarts(code: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch === 13) {
      // \r or \r\n
      if (i + 1 < code.length && code.charCodeAt(i + 1) === 10) {
        i++;
      }
      starts.push(i + 1);
    } else if (ch === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function offsetToLineCol(
  lineStarts: readonly number[],
  offset: number,
  codeLength: number,
): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(offset, codeLength));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  return {
    line: lineIdx + 1,
    column: clamped - lineStarts[lineIdx]! + 1,
  };
}

export function createTypeScriptParserAdapter(): ParserAdapter {
  return {
    name: "typescript",
    parse(code: string, filename: string): ParsedSource {
      const scriptKind = inferScriptKind(filename);
      const sourceFile = ts.createSourceFile(
        filename,
        code,
        ts.ScriptTarget.Latest,
        /* setParentNodes */ true,
        scriptKind,
      );
      const lineStarts = computeLineStarts(code);

      const positionToLineCol = (pos: number) =>
        offsetToLineCol(lineStarts, pos, code.length);

      const nodeSpan = (node: ts.Node): SpanInfo => {
        const start = node.getStart(sourceFile);
        const end = node.getEnd();
        const startLc = positionToLineCol(start);
        const endLc = positionToLineCol(end);
        return {
          file: filename,
          start,
          end,
          line: startLc.line,
          column: startLc.column,
          endLine: endLc.line,
          endColumn: endLc.column,
        };
      };

      const nodeText = (node: ts.Node): string =>
        code.slice(node.getStart(sourceFile), node.getEnd());

      return {
        filename,
        code,
        scriptKind,
        sourceFile,
        lineStarts,
        positionToLineCol,
        nodeSpan,
        nodeText,
      };
    },
  };
}

export const defaultParserAdapter: ParserAdapter = createTypeScriptParserAdapter();
