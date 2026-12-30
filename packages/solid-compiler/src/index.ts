/**
 * `@doeixd/uivm-solid-compiler` (re-exported via `@doeixd/uivm/solid-compiler`).
 *
 * Build-only custom Solid 2 JSX compiler frontend, UIVM static field-demand
 * extractor, AOT lowering passes, and full-app closed-loop optimizer pipeline
 * (`compileSolidApp`).
 */
import {
  analyzeApplication,
  optimizeApplication,
  type AnalyzeApplicationOptions,
  type ApplicationGraph,
  type FieldDemand,
  type OptimizeApplicationOptions,
  type OptimizeApplicationResult,
} from "@doeixd/uivm-planner/compiler";
import {
  compileSolidModule,
  encodeVlq,
  isReactiveExpression,
  type CompileSolidModuleMetadata,
  type CompileSolidModuleOptions,
  type CompileSolidModuleResult,
  type CompileTarget,
  type SourceMapV3,
} from "./codegen.js";
import {
  discoverSymbolMapsInFile,
  extractFieldDemands,
  extractModuleBindingsAndDemands,
  extractProjectFieldDemands,
  resolveProjectSymbolMaps,
  type DiscoveredFileSymbols,
  type ExtractFieldDemandsOptions,
  type ModuleDemandAnalysis,
  type ResolvedFileSymbolMaps,
  type ResolvedProjectSymbolMaps,
  type RowFieldReadSite,
  type ViewReactiveReadSite,
} from "./field-demand.js";
import type {
  ComponentCallIR,
  ComponentPropIR,
  ControlFlowIR,
  ControlFlowKind,
  ElementNamespace,
  ExpressionIR,
  TableWrapperKind,
  TemplateAttributeIR,
  TemplateElementIR,
  TextIR,
  UiDiagnostic,
  UiDiagnosticCode,
  UiNodeIR,
  UivmBindingIR,
  UivmBindingKind,
} from "./ir.js";
import {
  BOOLEAN_HTML_ATTRS,
  BOOLEAN_PROPS,
  CONTROL_FLOW_TAGS,
  DELEGATED_EVENTS,
  DOM_PROP_MAP,
  HTML_TAGS,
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
} from "./ir.js";
import {
  computeLineStarts,
  createTypeScriptParserAdapter,
  defaultParserAdapter,
  inferScriptKind,
  offsetToLineCol,
  type ParsedSource,
  type ParserAdapter,
  type SpanInfo,
} from "./parser.js";
import {
  collectUivmDiagnostics,
  findHoistableHSubtrees,
  findIncrementalKeyedListLowerings,
  tryLowerHCallToIR,
  type CollectUiDiagnosticsOptions,
  type HoistableHCall,
  type KeyedListLoweringEdit,
  type KeyedListLoweringReport,
} from "./uivm-passes.js";

export {
  BOOLEAN_HTML_ATTRS,
  BOOLEAN_PROPS,
  CONTROL_FLOW_TAGS,
  DELEGATED_EVENTS,
  DOM_PROP_MAP,
  HTML_TAGS,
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
  collectUivmDiagnostics,
  compileSolidModule,
  computeLineStarts,
  createTypeScriptParserAdapter,
  defaultParserAdapter,
  discoverSymbolMapsInFile,
  encodeVlq,
  extractFieldDemands,
  extractModuleBindingsAndDemands,
  extractProjectFieldDemands,
  resolveProjectSymbolMaps,
  findHoistableHSubtrees,
  findIncrementalKeyedListLowerings,
  inferScriptKind,
  isReactiveExpression,
  offsetToLineCol,
  tryLowerHCallToIR,
  type CollectUiDiagnosticsOptions,
  type CompileSolidModuleMetadata,
  type CompileSolidModuleOptions,
  type CompileSolidModuleResult,
  type CompileTarget,
  type ComponentCallIR,
  type ComponentPropIR,
  type ControlFlowIR,
  type ControlFlowKind,
  type DiscoveredFileSymbols,
  type ElementNamespace,
  type ExpressionIR,
  type ExtractFieldDemandsOptions,
  type HoistableHCall,
  type KeyedListLoweringEdit,
  type KeyedListLoweringReport,
  type ModuleDemandAnalysis,
  type ParsedSource,
  type ParserAdapter,
  type ResolvedFileSymbolMaps,
  type ResolvedProjectSymbolMaps,
  type RowFieldReadSite,
  type SourceMapV3,
  type SpanInfo,
  type TableWrapperKind,
  type TemplateAttributeIR,
  type TemplateElementIR,
  type TextIR,
  type UiDiagnostic,
  type UiDiagnosticCode,
  type UiNodeIR,
  type UivmBindingIR,
  type UivmBindingKind,
  type ViewReactiveReadSite,
};

// ============================================================================
// Full-App Closed-Loop Pipeline (`compileSolidApp`)
// ============================================================================

export interface CompileSolidAppOptions {
  /** Entry file (or entries) passed to `analyzeApplication` (e.g. `uivm.app.ts`). */
  readonly entry: string | readonly string[];
  readonly rootDir?: string;
  /** In-memory project files map (including `.tsx`, `.jsx`, `.ts`, `.js`). */
  readonly files: Readonly<Record<string, string>>;
  /** Extra analyzer options. */
  readonly analyzeOptions?: Omit<AnalyzeApplicationOptions, "entry" | "rootDir" | "files">;
  /** Extra optimizer options (e.g. `trace`, pass toggles, additional `externalDemands`). */
  readonly optimizerOptions?: Omit<OptimizeApplicationOptions, "graph">;
  /** Solid compiler options applied to UI modules (`.tsx`/`.jsx` and `.ts` when `aotTemplates` enabled). */
  readonly compileOptions?: Omit<CompileSolidModuleOptions, "filename" | "knownViews" | "viewNameMap" | "surfaceViewMap">;
  /** Optional custom parser adapter. */
  readonly parser?: ParserAdapter;
}

export interface CompileSolidAppResult {
  readonly graph: ApplicationGraph;
  readonly fieldDemands: readonly FieldDemand[];
  readonly optimization: OptimizeApplicationResult;
  readonly knownViews: Readonly<Record<string, readonly string[]>>;
  readonly compiledModules: Readonly<Record<string, CompileSolidModuleResult>>;
  readonly uiDiagnostics: readonly UiDiagnostic[];
}

/**
 * Derives `knownViews` (`viewName -> allowed field names`) from an `ApplicationGraph`
 * so `compileSolidModule` can emit `UIVM401` unknown-field diagnostics automatically.
 */
export function buildKnownViewsFromGraph(
  graph: ApplicationGraph,
): Record<string, readonly string[]> {
  const tableFields = new Map<string, readonly string[]>();
  for (const node of graph.nodes) {
    if (node.kind === "table" && node.metadata.fields && node.metadata.fields.length > 0) {
      tableFields.set(
        node.name,
        node.metadata.fields.map((f) => f.name),
      );
    }
  }

  const knownViews: Record<string, readonly string[]> = {};
  for (const node of graph.nodes) {
    if (node.kind !== "view" && node.kind !== "derivedView" && node.kind !== "derivedValue") {
      continue;
    }
    const cols = new Set<string>();
    if (node.metadata.selectedFields && node.metadata.selectedFields.length > 0) {
      for (const f of node.metadata.selectedFields) cols.add(f);
    } else {
      for (const tName of node.metadata.tables ?? []) {
        for (const f of tableFields.get(tName) ?? []) cols.add(f);
      }
    }
    for (const inc of node.metadata.includes ?? []) {
      cols.add(inc.field);
    }
    if (cols.size > 0) {
      knownViews[node.name] = [...cols].sort();
    }
  }
  return knownViews;
}

/**
 * Derives `knownRelations` (`viewName -> declared include field names`) from an
 * `ApplicationGraph` so `.length` on scalar columns is never mistaken for a
 * count-only relation read.
 */
export function buildKnownRelationsFromGraph(
  graph: ApplicationGraph,
): Record<string, readonly string[]> {
  const knownRelations: Record<string, readonly string[]> = {};
  for (const node of graph.nodes) {
    if (node.kind !== "view" && node.kind !== "derivedView" && node.kind !== "derivedValue") {
      continue;
    }
    const rels = new Set<string>();
    for (const inc of node.metadata.includes ?? []) {
      rels.add(inc.field);
    }
    knownRelations[node.name] = [...rels].sort();
  }
  return knownRelations;
}

/**
 * Closed-loop whole-app Solid + UIVM compilation pipeline:
 *   1. Run `analyzeApplication({ entry, rootDir, files })` to produce `ApplicationGraph`
 *      (including canonical `knownViews` and declared `knownRelations`).
 *   2. Resolve cross-file symbol maps via module-qualified import/export paths and
 *      extract JSX / `h.*` `FieldDemand[]` across all project files.
 *   3. Run `optimizeApplication({ graph, externalDemands })` to prune unused columns,
 *      rewrite count-only `include()`s to `relCount`, merge route cuts, and push predicates.
 *   4. Compile UI modules via `compileSolidModule` with `knownViews` wired for `UIVM401`–`UIVM403`.
 */
export function compileSolidApp(options: CompileSolidAppOptions): CompileSolidAppResult {
  const parser = options.parser ?? defaultParserAdapter;

  // 1. Analyze ApplicationGraph first so declared relations and views are exact
  const graph = analyzeApplication({
    entry: options.entry,
    ...(options.rootDir ? { rootDir: options.rootDir } : {}),
    files: options.files,
    ...(options.analyzeOptions ?? {}),
  });
  const knownViews = buildKnownViewsFromGraph(graph);
  const knownRelations = buildKnownRelationsFromGraph(graph);

  // 2. Resolve module-qualified cross-file symbol maps & extract JSX/`h.*` field demands
  const sortedFilenames = Object.keys(options.files).sort();
  const parsedFiles = sortedFilenames.map((filename) =>
    parser.parse(options.files[filename]!, filename),
  );
  const resolvedSymbols = resolveProjectSymbolMaps(parsedFiles, knownRelations);

  const fieldDemands: FieldDemand[] = [];
  for (const parsed of parsedFiles) {
    const fileMaps = resolvedSymbols.byFile.get(parsed.filename);
    const analysis = extractModuleBindingsAndDemands(parsed, {
      parser,
      viewNameMap: fileMaps?.viewNameMap ?? {},
      surfaceViewMap: fileMaps?.surfaceViewMap ?? {},
      namespaceViewMap: fileMaps?.namespaceViewMap ?? {},
      ambiguousViewNames: fileMaps?.ambiguousViewNames,
      knownRelations: fileMaps?.knownRelations ?? resolvedSymbols.knownRelations,
    });
    fieldDemands.push(...analysis.demands);
  }

  // 3. Optimize whole app with extracted UI demands
  const externalDemands: readonly FieldDemand[] = [
    ...fieldDemands,
    ...(options.optimizerOptions?.externalDemands ?? []),
  ];
  const optimization = optimizeApplication({
    ...(options.optimizerOptions ?? {}),
    graph,
    externalDemands,
  });

  // 4. Compile UI modules with module-qualified symbol maps & `knownViews` for UIVM401–UIVM403
  const compiledModules: Record<string, CompileSolidModuleResult> = {};
  const uiDiagnostics: UiDiagnostic[] = [];

  for (const filename of sortedFilenames) {
    const lower = filename.toLowerCase();
    const isJsx = lower.endsWith(".tsx") || lower.endsWith(".jsx");
    const isTs = lower.endsWith(".ts") || lower.endsWith(".js");
    const src = options.files[filename]!;
    if (!isJsx && !(isTs && (src.includes("h.") || src.includes("useView(")))) {
      continue;
    }
    const fileMaps = resolvedSymbols.byFile.get(filename);
    const compiled = compileSolidModule(src, {
      ...(options.compileOptions ?? {}),
      filename,
      knownViews,
      knownRelations: fileMaps?.knownRelations ?? resolvedSymbols.knownRelations,
      viewNameMap: fileMaps?.viewNameMap ?? {},
      surfaceViewMap: fileMaps?.surfaceViewMap ?? {},
      namespaceViewMap: fileMaps?.namespaceViewMap ?? {},
      ...(fileMaps?.ambiguousViewNames ? { ambiguousViewNames: fileMaps.ambiguousViewNames } : {}),
      parser,
    });
    compiledModules[filename] = compiled;
    uiDiagnostics.push(...compiled.diagnostics);
  }

  return {
    graph,
    fieldDemands,
    optimization,
    knownViews,
    compiledModules,
    uiDiagnostics,
  };
}
