/**
 * First-party Vite plugin (`@doeixd/uivm/vite`) with ZERO runtime `vite` or
 * `@solidjs/vite-plugin` dependency (structural interfaces only).
 *
 * Automatically configures:
 * - SolidJS 2.0 `"browser"` resolve conditions for standalone client builds, or
 *   clean `"integrated"` composition with `@solidjs/vite-plugin`
 * - Deduplication for `solid-js`, `@solidjs/signals`, `@tanstack/db`, and `effect`
 * - Generational dev-server runtime lifecycle (`createDevRuntimeManager`) with
 *   request lease draining, stale-load self-disposal, transitive HMR invalidation,
 *   and at-most-once async teardown
 * - `virtual:uivm/*` module resolution, zero-cost production DevTools no-op stub,
 *   and `UIVM103` browser→server import guards
 */
import {
  toNodeHandler,
  type NodeIncomingMessageLike,
  type NodeMiddleware,
  type NodeServerResponseLike,
  type UivmHandler,
} from "@doeixd/uivm-planner/server";
import type { OptimizeApplicationOptions } from "@doeixd/uivm-planner/compiler";
import type { SsrRenderer } from "./ssr.js";

export interface ViteResolveConfigLike {
  conditions?: string[];
  dedupe?: string[];
}

export interface ViteUserConfigLike {
  resolve?: ViteResolveConfigLike;
}

export interface ViteConfigEnvLike {
  readonly command?: "serve" | "build";
  readonly mode?: string;
  readonly isSsrBuild?: boolean;
}

export interface VitePluginMetaLike {
  readonly name?: string;
}

export interface ViteResolvedConfigLike {
  readonly command?: "serve" | "build";
  readonly mode?: string;
  readonly root?: string;
  readonly plugins?: readonly VitePluginMetaLike[];
  readonly build?: {
    readonly ssr?: boolean | string;
  };
  readonly resolve?: ViteResolveConfigLike;
}

export interface ViteResolveIdOptionsLike {
  readonly ssr?: boolean;
  readonly isEntry?: boolean;
}

export interface ViteTransformOptionsLike {
  readonly ssr?: boolean;
}

export interface ViteTransformResultLike {
  readonly code: string;
  readonly map?: {
    readonly version: 3;
    readonly file: string;
    readonly sources: readonly string[];
    readonly sourcesContent?: readonly string[];
    readonly names: readonly string[];
    readonly mappings: string;
  } | null;
}

export interface ViteModuleNodeLike {
  readonly id?: string | null;
  readonly file?: string | null;
  readonly url?: string | null;
  readonly importers?: ReadonlySet<ViteModuleNodeLike> | Iterable<ViteModuleNodeLike>;
  readonly importedModules?: ReadonlySet<ViteModuleNodeLike> | Iterable<ViteModuleNodeLike>;
}

export interface ViteModuleGraphLike {
  getModuleById?(id: string): ViteModuleNodeLike | undefined;
  getModulesByFile?(
    file: string,
  ): ReadonlySet<ViteModuleNodeLike> | Iterable<ViteModuleNodeLike> | undefined;
  idToModuleMap?: ReadonlyMap<string, ViteModuleNodeLike>;
  fileToModulesMap?: ReadonlyMap<string, ReadonlySet<ViteModuleNodeLike>>;
  invalidateModule?(mod: ViteModuleNodeLike): void;
}

export interface ViteEnvironmentLike {
  readonly name?: string;
  readonly moduleGraph?: ViteModuleGraphLike;
}

export interface ViteDevServerLike {
  readonly middlewares: {
    use(
      fn: (
        req: NodeIncomingMessageLike,
        res: NodeServerResponseLike,
        next: (err?: unknown) => void,
      ) => void,
    ): unknown;
  };
  readonly httpServer?: {
    once(event: string, listener: () => void): unknown;
  } | null;
  readonly config?: {
    readonly root?: string;
  };
  readonly moduleGraph?: ViteModuleGraphLike;
  readonly environments?: Readonly<Record<string, ViteEnvironmentLike | undefined>>;
  ssrLoadModule(url: string): Promise<Record<string, any>>;
  ssrFixStacktrace?(err: Error): void;
}

export interface ViteHmrContextLike {
  readonly file: string;
  readonly timestamp?: number;
  readonly modules?: readonly ViteModuleNodeLike[];
  readonly server?: ViteDevServerLike;
}

export interface ViteHotUpdateContextLike {
  readonly file: string;
  readonly timestamp?: number;
  readonly modules?: readonly ViteModuleNodeLike[];
  readonly server?: ViteDevServerLike;
  readonly environment?: ViteEnvironmentLike;
}

export interface ViteIndexHtmlTransformContextLike {
  readonly path?: string;
  readonly filename?: string;
  readonly originalUrl?: string;
  readonly server?: ViteDevServerLike;
  readonly req?: NodeIncomingMessageLike;
}

export interface UivmDevServerEntry {
  readonly handler: UivmHandler;
  readonly ssr?: SsrRenderer<any>;
  readonly getSession?: (req?: NodeIncomingMessageLike) => unknown | Promise<unknown>;
  readonly getExtra?: (req?: NodeIncomingMessageLike) => unknown | Promise<unknown>;
  /**
   * Optional custom teardown callback. When provided, it owns full teardown for this
   * loaded generation (e.g. closing handler, server, and database connections).
   * When absent, falls back to `handler.close()`. Guaranteed called at most once.
   */
  readonly dispose?: () => void | Promise<void>;
}

export interface UivmViteDevtoolsOptions {
  readonly host?: "overlay" | "vite" | "none";
  readonly capture?: "metadata" | "public";
  readonly solid?: "auto" | "off";
}

export interface UivmViteCompilerOptions {
  readonly types?: boolean;
  readonly plans?: "off" | "analyze" | "precompile";
  readonly projections?: "off" | "report" | "optimize";
  readonly splitSurfaces?: "explicit" | "auto";
  readonly dom?: boolean;
}

export interface UivmViteSolidCompilerOptions {
  readonly generate?: "dom" | "ssr" | "hydrate";
  readonly runtimeImport?: string;
  readonly solidImport?: string;
  readonly uivmPasses?: boolean;
  readonly sourceMap?: boolean;
  readonly knownViews?: Readonly<Record<string, readonly string[]>>;
  readonly viewNameMap?: Readonly<Record<string, string>>;
  /** Emit HMR boundary acceptance preserving warm UIVM client cuts in `vite dev`. Defaults to `true`. */
  readonly hmr?: boolean;
}

export type UivmViteOptimizerOptions = Omit<OptimizeApplicationOptions, "graph"> & {
  /** Optional in-memory project file map for diskless/virtual `virtual:uivm/plans` optimization. */
  readonly files?: Readonly<Record<string, string>>;
  /** Optional explicit entry path override (defaults to `options.app`). */
  readonly entry?: string | readonly string[];
  /** Optional project root directory override (defaults to Vite's resolved root). */
  readonly rootDir?: string;
};

export type UivmVirtualModuleProvider = string | (() => string | Promise<string>);

export interface UivmVitePluginOptions {
  /**
   * Optional dev-server integration. Point `entry` at a server module exporting
   * either a `UivmHandler` (default/named export) or
   * `{ handler, ssr?, getSession?, getExtra?, dispose? }`.
   */
  readonly devServer?: {
    /** Module path loaded via `viteServer.ssrLoadModule(entry)` (e.g. `"/src/server/dev-entry.ts"`). */
    readonly entry: string;
    /** Export name to read from `entry`. Defaults to `"default"`. */
    readonly exportName?: string;
    /** Enable live SSR HTML injection in `vite dev` via `transformIndexHtml`. Defaults to `true` when `ssr` is exported. */
    readonly ssr?: boolean;
    /**
     * Maximum time (in ms) to wait for active requests on a retiring generation to
     * drain before forcing disposal (closing SSE streams, etc.). Defaults to `2000`.
     */
    readonly drainTimeoutMs?: number;
    /** Optional additional file paths whose edits should invalidate the dev runtime. */
    readonly watchFiles?: readonly string[];
  };
  /**
   * Composition mode with Solid 2:
   * - `"standalone"` (default): UIVM manages `"browser"` resolve conditions for client builds.
   * - `"integrated"`: Defers resolve conditions to `@solidjs/vite-plugin`, merges `resolve.dedupe`,
   *   and validates in `configResolved` that a Solid plugin is registered.
   * - `"uivm"`: Compiles `.tsx`/`.jsx` (and optionally `.ts` with `aotTemplates: true`) via UIVM's
   *   first-party Solid 2 compiler frontend (`@doeixd/uivm/solid-compiler`) with automatic keyed list
   *   lowering, AOT template hoisting, dual DOM/SSR codegen, and warm client-cut HMR preservation.
   */
  readonly solid?: "standalone" | "integrated" | "uivm";
  /**
   * Enable AOT `h.*` static subtree hoisting in `.ts`/`.js` files.
   * Defaults to `false` unless explicitly enabled.
   */
  readonly aotTemplates?: boolean;
  /**
   * Enable automatic whole-app query optimization for `virtual:uivm/plans`
   * (runs `extractProjectFieldDemands` + `analyzeApplication` + `optimizeApplication`).
   */
  readonly optimizer?: boolean | UivmViteOptimizerOptions;
  /** Extra options forwarded to `compileSolidModule` when `solid: "uivm"` or `aotTemplates: true`. */
  readonly solidCompiler?: UivmViteSolidCompilerOptions;
  /** Optional dedicated `uivm.app.ts` entry for static inspection and virtual modules. */
  readonly app?: string;
  /** Optional schema entry path for static analysis and virtual modules. */
  readonly schema?: string;
  /** Development tools configuration. Production builds always emit a zero-cost no-op stub. */
  readonly devtools?: UivmViteDevtoolsOptions;
  /** Optional compiler & analysis configuration. */
  readonly compiler?: UivmViteCompilerOptions;
  /** Per-code diagnostic severity overrides (e.g. `{ UIVM103: "error" }`). */
  readonly diagnostics?: Readonly<Record<string, "error" | "warn" | "off">>;
  /** Custom virtual module providers keyed by `"virtual:uivm/<name>"` or `"<name>"`. */
  readonly virtualModules?: Readonly<Record<string, UivmVirtualModuleProvider>>;
  /** Extra packages to append to `resolve.dedupe`. */
  readonly dedupe?: readonly string[];
  /** Disable SolidJS 2.0 browser condition auto-injection if using custom SSR-only Vite builds. */
  readonly browserConditions?: boolean;
}

export interface DevRuntimeLease {
  readonly generation: number;
  readonly entry: UivmDevServerEntry;
  readonly middleware: NodeMiddleware;
  release(): void;
}

export interface DevRuntimeManagerOptions {
  readonly entry: string;
  readonly exportName?: string;
  /** Max time (ms) to wait for active requests to finish draining before forcing teardown. Defaults to `2000`. */
  readonly drainTimeoutMs?: number;
  /** Optional custom module loader override (defaults to `server.ssrLoadModule`). */
  readonly loadModule?: (server: ViteDevServerLike, entry: string) => Promise<Record<string, any>>;
}

export interface DevRuntimeManager {
  /** Monotonic generation counter (starts at 1, incremented on every invalidation / close). */
  readonly generation: number;
  /** Whether the manager has been permanently closed. */
  readonly closed: boolean;
  /** Currently active loaded generation number, or `undefined` if unloaded / invalidated. */
  readonly activeGeneration: number | undefined;
  /** Currently active loaded entry, or `undefined` if unloaded / invalidated. */
  readonly currentEntry: UivmDevServerEntry | undefined;
  /** Active request lease count for the active generation (or a specific generation number). */
  activeLeases(generation?: number): number;
  /**
   * Ensure the current generation is loaded. Concurrent calls for the same generation
   * share ONE `ssrLoadModule` call. Stale loads self-dispose and never overwrite newer generations.
   */
  load(server: ViteDevServerLike): Promise<UivmDevServerEntry>;
  /**
   * Acquire a request lease on the current active generation. Retiring generations stop
   * admitting new leases immediately. Caller MUST invoke `lease.release()` on completion.
   */
  acquireLease(server: ViteDevServerLike): Promise<DevRuntimeLease>;
  /**
   * Synchronous fast-path lease acquisition when the current generation is already loaded & active.
   * Returns `undefined` if not yet loaded, invalidated, or closed.
   */
  tryAcquireLeaseSync(): DevRuntimeLease | undefined;
  /**
   * Increment the generation counter monotonically, clear cached entry/middleware/loadPromise
   * atomically, stop admitting new requests to the retiring generation, drain active leases
   * up to `drainTimeoutMs`, and dispose the retired generation at most once.
   */
  invalidate(reason?: string): Promise<void>;
  /**
   * Permanently close the runtime manager (e.g. on `httpServer` `"close"`).
   * Safe to call multiple times; guarantees at-most-once disposal per loaded generation.
   */
  close(): Promise<void>;
}

export interface VitePluginHookContextLike {
  addWatchFile?(id: string): void;
  warn?(
    warning:
      | string
      | {
          readonly message: string;
          readonly id?: string;
          readonly loc?: { readonly line: number; readonly column: number };
        },
  ): void;
  error?(
    err:
      | string
      | {
          readonly message: string;
          readonly id?: string;
          readonly loc?: { readonly line: number; readonly column: number };
        },
  ): never;
}

export interface UivmVitePlugin {
  readonly name: "uivm";
  readonly enforce?: "pre" | "post";
  /** Generational dev runtime manager when `devServer` is configured. */
  readonly devRuntime?: DevRuntimeManager;
  config(
    userConfig: ViteUserConfigLike,
    env?: ViteConfigEnvLike,
  ): ViteUserConfigLike;
  configResolved?(config: ViteResolvedConfigLike): void;
  resolveId?(
    source: string,
    importer?: string,
    options?: ViteResolveIdOptionsLike,
  ): string | null | undefined;
  load?(
    this: VitePluginHookContextLike | void,
    id: string,
    options?: { readonly ssr?: boolean },
  ): string | null | undefined | Promise<string | null | undefined>;
  transform?(
    this: VitePluginHookContextLike | void,
    code: string,
    id: string,
    options?: ViteTransformOptionsLike,
  ):
    | ViteTransformResultLike
    | null
    | undefined
    | Promise<ViteTransformResultLike | null | undefined>;
  configureServer?(server: ViteDevServerLike): void;
  handleHotUpdate?(ctx: ViteHmrContextLike): Promise<void> | void;
  hotUpdate?(ctx: ViteHotUpdateContextLike): Promise<void> | void;
  transformIndexHtml?(
    html: string,
    ctx?: ViteIndexHtmlTransformContextLike,
  ): Promise<string> | string;
}

export const UIVM_VIRTUAL_MODULE_NAMES = [
  "schema",
  "validators",
  "forms",
  "db",
  "collections",
  "queries",
  "actions",
  "routes",
  "plans",
  "devtools",
] as const;

export type UivmVirtualModuleName = (typeof UIVM_VIRTUAL_MODULE_NAMES)[number];

const BUILTIN_VIRTUAL_NAMES: ReadonlySet<string> = new Set(UIVM_VIRTUAL_MODULE_NAMES);
const VIRTUAL_PREFIX = "virtual:uivm/";
const RESOLVED_VIRTUAL_PREFIX = "\0virtual:uivm/";

const DEVTOOLS_PROD_NOOP_STUB = [
  "export function mountDevtools() { return { unmount() {} }; }",
  "export const enabled = false;",
  "export default { enabled, mountDevtools };",
].join("\n");

const SERVER_ONLY_PACKAGES = [
  "@doeixd/uivm/server",
  "@doeixd/uivm/node",
  "@doeixd/uivm-planner/server",
] as const;

const DEFAULT_DEDUPE = [
  "solid-js",
  "@solidjs/signals",
  "@tanstack/db",
  "effect",
] as const;

const DEFAULT_DRAIN_TIMEOUT_MS = 2_000;

interface GenerationRecord {
  readonly generation: number;
  readonly entry: UivmDevServerEntry;
  readonly middleware: NodeMiddleware;
  retired: boolean;
  activeLeases: number;
  drainWaiters: Array<() => void>;
  disposePromise: Promise<void> | undefined;
  disposed: boolean;
}

function isUivmHandlerLike(value: unknown): value is UivmHandler {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as UivmHandler).matches === "function" &&
    typeof (value as UivmHandler).tryHandle === "function" &&
    typeof (value as UivmHandler).close === "function" &&
    "server" in value
  );
}

function mergeUnique(lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function normalizePath(rawPath: string): string {
  let clean = rawPath.split(/[?#]/, 1)[0] ?? "";
  clean = clean.replace(/\\/g, "/");
  clean = clean.replace(/\/+/g, "/");
  clean = clean.replace(/^([A-Za-z]):\//, (_, drive: string) => `${drive.toLowerCase()}:/`);
  if (clean.startsWith("./")) {
    clean = clean.slice(2);
  }
  if (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function stripLeadingSlash(p: string): string {
  return p.startsWith("/") ? p.slice(1) : p;
}

function stripScriptExtension(p: string): string {
  return p.replace(/\.(?:[cm]?[jt]sx?)$/i, "");
}

function joinPosix(base: string, rel: string): string {
  const normBase = normalizePath(base);
  const normRel = stripLeadingSlash(normalizePath(rel));
  if (!normBase) return `/${normRel}`;
  if (!normRel) return normBase;
  return `${normBase}/${normRel}`;
}

function resolveRelativePosixPath(fromFile: string, relativeSpec: string): string {
  const normFrom = normalizePath(fromFile);
  const lastSlash = normFrom.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? normFrom.slice(0, lastSlash) : "";
  const isAbs = baseDir.startsWith("/");
  const driveMatch = /^([a-z]:)(?:\/(.*))?$/.exec(baseDir);

  let prefix = "";
  let baseParts: string[];
  if (driveMatch) {
    prefix = `${driveMatch[1]}/`;
    baseParts = driveMatch[2] ? driveMatch[2].split("/").filter(Boolean) : [];
  } else if (isAbs) {
    prefix = "/";
    baseParts = baseDir.slice(1).split("/").filter(Boolean);
  } else {
    baseParts = baseDir ? baseDir.split("/").filter(Boolean) : [];
  }

  const cleanRel = (relativeSpec.split(/[?#]/, 1)[0] ?? "").replace(/\\/g, "/");
  const relParts = cleanRel.split("/");
  const stack = [...baseParts];
  for (const seg of relParts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return `${prefix}${stack.join("/")}`;
}

function isAbsolutePosixOrWindows(p: string): boolean {
  return p.startsWith("/") || /^[a-z]:\//i.test(p);
}

function pathLookupVariants(rawPath: string): string[] {
  const clean = (rawPath.split(/[?#]/, 1)[0] ?? "").replace(/\\/g, "/").replace(/\/+/g, "/");
  const norm = normalizePath(rawPath);
  const variants: string[] = [rawPath, clean, norm];
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(clean);
  if (driveMatch) {
    const upper = `${driveMatch[1]!.toUpperCase()}:/${driveMatch[2]!}`;
    const lower = `${driveMatch[1]!.toLowerCase()}:/${driveMatch[2]!}`;
    variants.push(upper, lower, upper.replace(/\//g, "\\"), lower.replace(/\//g, "\\"));
  }
  return mergeUnique([variants]);
}

function pathsMatch(
  candidate: string | null | undefined,
  target: string,
  root?: string,
  allowExtensionEquivalence = false,
): boolean {
  if (!candidate) return false;
  const normCandidate = normalizePath(candidate);
  const normTarget = normalizePath(target);
  if (!normCandidate || !normTarget) return false;

  const normRoot = root ? normalizePath(root) : undefined;
  const targetAlreadyRooted =
    normRoot !== undefined &&
    (normTarget === normRoot || normTarget.startsWith(`${normRoot}/`) || /^[a-z]:\//.test(normTarget));
  const resolvedTarget = normRoot
    ? targetAlreadyRooted
      ? normTarget
      : joinPosix(normRoot, normTarget)
    : undefined;
  const candidateUnderRoot =
    normRoot !== undefined &&
    (normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`));

  const compareExactOrIndex = (a: string, b: string): boolean => {
    if (a === b) return true;
    if (allowExtensionEquivalence && `${a}/index` === b) return true;
    return false;
  };

  const compare = (a: string, b: string): boolean => {
    if (compareExactOrIndex(a, b)) return true;
    // If both are full paths under a known root, require exact match (avoid matching /repo/other/src/server/dev-entry.ts)
    if (candidateUnderRoot && resolvedTarget && (a === resolvedTarget || b === resolvedTarget)) {
      return false;
    }
    const bWithSlash = b.startsWith("/") ? b : `/${b}`;
    const aWithSlash = a.startsWith("/") ? a : `/${a}`;
    if (a.endsWith(bWithSlash) || b.endsWith(aWithSlash)) return true;
    if (allowExtensionEquivalence) {
      const aIdx = `${a}/index`;
      const aIdxWithSlash = aIdx.startsWith("/") ? aIdx : `/${aIdx}`;
      if (b.endsWith(aIdxWithSlash) || aIdx.endsWith(bWithSlash)) return true;
    }
    return false;
  };

  if (candidateUnderRoot && resolvedTarget) {
    if (compareExactOrIndex(normCandidate, resolvedTarget)) return true;
    if (allowExtensionEquivalence) {
      const strippedCandidate = stripScriptExtension(normCandidate);
      const strippedResolved = stripScriptExtension(resolvedTarget);
      if (compareExactOrIndex(strippedCandidate, strippedResolved)) return true;
    }
    return false;
  }

  // If both candidate and target are full Windows drive paths, never allow loose suffix matching across drives/roots
  if (/^[a-z]:\//.test(normCandidate) && /^[a-z]:\//.test(normTarget)) {
    if (compareExactOrIndex(normCandidate, normTarget)) return true;
    if (allowExtensionEquivalence) {
      return compareExactOrIndex(stripScriptExtension(normCandidate), stripScriptExtension(normTarget));
    }
    return false;
  }

  if (compare(normCandidate, normTarget)) return true;
  if (resolvedTarget && !isAbsolutePosixOrWindows(normTarget.replace(/^\//, ""))) {
    if (compare(normCandidate, resolvedTarget)) return true;
  }

  if (allowExtensionEquivalence) {
    const strippedCandidate = stripScriptExtension(normCandidate);
    const strippedTarget = stripScriptExtension(normTarget);
    if (compare(strippedCandidate, strippedTarget)) return true;
    if (resolvedTarget) {
      const strippedResolved = stripScriptExtension(resolvedTarget);
      if (compare(strippedCandidate, strippedResolved)) return true;
    }
  }

  return false;
}

function nodeMatchesPath(
  node: ViteModuleNodeLike,
  target: string,
  root?: string,
): boolean {
  return (
    pathsMatch(node.file, target, root) ||
    pathsMatch(node.id, target, root) ||
    pathsMatch(node.url, target, root)
  );
}

function collectModuleGraphs(
  server?: ViteDevServerLike,
  environment?: ViteEnvironmentLike,
): ViteModuleGraphLike[] {
  const graphs: ViteModuleGraphLike[] = [];
  const seen = new Set<ViteModuleGraphLike>();
  const add = (g?: ViteModuleGraphLike) => {
    if (g && !seen.has(g)) {
      seen.add(g);
      graphs.push(g);
    }
  };

  add(environment?.moduleGraph);
  add(server?.moduleGraph);
  if (server?.environments) {
    for (const env of Object.values(server.environments)) {
      add(env?.moduleGraph);
    }
  }
  return graphs;
}

function findEntryModuleNodes(
  graphs: readonly ViteModuleGraphLike[],
  entry: string,
  root?: string,
): ViteModuleNodeLike[] {
  const found: ViteModuleNodeLike[] = [];
  const seen = new Set<ViteModuleNodeLike>();
  const add = (node?: ViteModuleNodeLike) => {
    if (node && !seen.has(node)) {
      seen.add(node);
      found.push(node);
    }
  };

  const normEntry = normalizePath(entry);
  const resolvedWithRoot = root ? joinPosix(root, normEntry) : undefined;
  const candidates = mergeUnique([
    pathLookupVariants(entry),
    [
      normEntry,
      stripLeadingSlash(normEntry),
      `/${stripLeadingSlash(normEntry)}`,
    ],
    resolvedWithRoot ? pathLookupVariants(resolvedWithRoot) : undefined,
  ]);

  for (const graph of graphs) {
    for (const candidate of candidates) {
      add(graph.getModuleById?.(candidate));
      const byFile = graph.getModulesByFile?.(candidate);
      if (byFile) {
        for (const mod of byFile) add(mod);
      }
    }
    if (graph.idToModuleMap) {
      for (const [id, mod] of graph.idToModuleMap.entries()) {
        if (pathsMatch(id, entry, root) || nodeMatchesPath(mod, entry, root)) {
          add(mod);
        }
      }
    }
    if (graph.fileToModulesMap) {
      for (const [file, mods] of graph.fileToModulesMap.entries()) {
        if (pathsMatch(file, entry, root)) {
          for (const mod of mods) add(mod);
        }
      }
    }
  }

  return found;
}

function isFileRelevantToDevEntry(
  file: string,
  entry: string,
  watchFiles: readonly string[] | undefined,
  modules: readonly ViteModuleNodeLike[] | undefined,
  server: ViteDevServerLike | undefined,
  environment: ViteEnvironmentLike | undefined,
  root: string | undefined,
): boolean {
  // 1. Direct match on devServer.entry
  if (pathsMatch(file, entry, root)) {
    return true;
  }

  // 2. Explicit watchFiles match
  if (watchFiles) {
    for (const watched of watchFiles) {
      if (pathsMatch(file, watched, root)) {
        return true;
      }
    }
  }

  const graphs = collectModuleGraphs(server, environment);
  const changedModulesSet = new Set<ViteModuleNodeLike>(modules ?? []);

  // 3. Forward transitive walk from devServer.entry via importedModules
  const entryNodes = findEntryModuleNodes(graphs, entry, root);
  if (entryNodes.length > 0) {
    const visited = new Set<ViteModuleNodeLike>();
    const queue: ViteModuleNodeLike[] = [...entryNodes];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      if (changedModulesSet.has(current) || nodeMatchesPath(current, file, root)) {
        return true;
      }
      if (current.importedModules) {
        for (const dep of current.importedModules) {
          if (!visited.has(dep)) queue.push(dep);
        }
      }
    }
  }

  // 4. Backward transitive walk from changed file/modules via importers
  const startChanged: ViteModuleNodeLike[] = [...changedModulesSet];
  const fileVariants = pathLookupVariants(file);
  for (const graph of graphs) {
    for (const variant of fileVariants) {
      const byId = graph.getModuleById?.(variant);
      if (byId) startChanged.push(byId);
      const byFile = graph.getModulesByFile?.(variant);
      if (byFile) {
        for (const mod of byFile) startChanged.push(mod);
      }
    }
  }

  if (startChanged.length > 0) {
    const visited = new Set<ViteModuleNodeLike>();
    const queue: ViteModuleNodeLike[] = [...startChanged];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      if (nodeMatchesPath(current, entry, root)) {
        return true;
      }
      if (current.importers) {
        for (const imp of current.importers) {
          if (!visited.has(imp)) queue.push(imp);
        }
      }
    }
  }

  return false;
}

function removeListenerCompat(
  emitter: {
    off?(event: string, listener: (...args: any[]) => void): unknown;
    removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  },
  event: string,
  listener: (...args: any[]) => void,
): void {
  if (typeof emitter.off === "function") {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener);
  }
}

async function resolveDevEntry(
  mod: Record<string, any>,
  exportName: string,
): Promise<UivmDevServerEntry> {
  let candidate = mod[exportName] ?? (exportName === "default" ? mod : undefined);
  if (typeof candidate === "function") {
    candidate = await candidate();
  }
  if (isUivmHandlerLike(candidate)) {
    return {
      handler: candidate,
      ...(mod.ssr ? { ssr: mod.ssr } : {}),
      ...(typeof mod.getSession === "function" ? { getSession: mod.getSession } : {}),
      ...(typeof mod.getExtra === "function" ? { getExtra: mod.getExtra } : {}),
      ...(typeof mod.dispose === "function" ? { dispose: mod.dispose } : {}),
    };
  }
  if (candidate && typeof candidate === "object" && isUivmHandlerLike(candidate.handler)) {
    return candidate as UivmDevServerEntry;
  }
  throw new Error(
    `[uivm:vite] devServer.entry must export a UivmHandler or { handler, ssr?, dispose? } (checked export "${exportName}")`,
  );
}

function disposeEntry(entry: UivmDevServerEntry): Promise<void> {
  try {
    const result =
      typeof entry.dispose === "function" ? entry.dispose() : entry.handler.close();
    return Promise.resolve(result).catch(() => {
      /* ignore teardown errors */
    });
  } catch {
    return Promise.resolve();
  }
}

function disposeRecordOnce(record: GenerationRecord): Promise<void> {
  if (record.disposePromise) return record.disposePromise;
  record.retired = true;
  record.disposed = true;
  record.disposePromise = disposeEntry(record.entry);
  return record.disposePromise;
}

/**
 * Generational dev-runtime lifecycle manager shared across HTTP middleware,
 * SSR HTML transformation, HMR invalidation, and dev-server shutdown.
 *
 * Guarantees:
 * - Concurrent requests for the same generation await ONE `ssrLoadModule` call.
 * - Stale `ssrLoadModule` resolutions from superseded generations self-dispose
 *   immediately and NEVER overwrite a newer generation.
 * - Retiring generations stop admitting new requests immediately, drain active
 *   leases up to `drainTimeoutMs`, and then run `dispose()` (or `handler.close()`)
 *   at most once (closing SSE streams so reload never hangs).
 * - Failed reloads surface their error without bricking subsequent reloads.
 */
export function createDevRuntimeManager(
  options: DevRuntimeManagerOptions,
): DevRuntimeManager {
  const exportName = options.exportName ?? "default";
  const drainTimeoutMs = Math.max(0, options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
  const loader = options.loadModule ?? ((server: ViteDevServerLike, entry: string) => server.ssrLoadModule(entry));

  let generation = 1;
  let closed = false;
  let activeRecord: GenerationRecord | undefined;
  let loadPromise: Promise<GenerationRecord> | undefined;
  let loadPromiseGen: number | undefined;

  const retiringRecords = new Set<GenerationRecord>();
  const retiringPromises = new Map<GenerationRecord, Promise<void>>();
  const recordsByGeneration = new Map<number, GenerationRecord>();

  const createLease = (record: GenerationRecord): DevRuntimeLease => {
    record.activeLeases++;
    let released = false;
    return {
      generation: record.generation,
      entry: record.entry,
      middleware: record.middleware,
      release() {
        if (released) return;
        released = true;
        record.activeLeases = Math.max(0, record.activeLeases - 1);
        if (record.retired && record.activeLeases === 0) {
          const waiters = record.drainWaiters.splice(0);
          for (const wake of waiters) wake();
        }
      },
    };
  };

  const retireRecord = (record: GenerationRecord, immediate = false): Promise<void> => {
    record.retired = true;
    if (record.disposed) {
      return record.disposePromise ?? Promise.resolve();
    }

    if (immediate || record.activeLeases <= 0) {
      const waiters = record.drainWaiters.splice(0);
      for (const wake of waiters) wake();
      const promise = disposeRecordOnce(record).finally(() => {
        retiringRecords.delete(record);
        retiringPromises.delete(record);
        recordsByGeneration.delete(record.generation);
      });
      return promise;
    }

    const existing = retiringPromises.get(record);
    if (existing) return existing;

    retiringRecords.add(record);
    const drainPromise = new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        void disposeRecordOnce(record).finally(() => {
          retiringRecords.delete(record);
          retiringPromises.delete(record);
          recordsByGeneration.delete(record.generation);
          resolve();
        });
      };

      record.drainWaiters.push(finish);

      if (record.activeLeases <= 0 || drainTimeoutMs <= 0) {
        finish();
        return;
      }

      timer = setTimeout(finish, drainTimeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
      }
    });

    retiringPromises.set(record, drainPromise);
    return drainPromise;
  };

  const startLoad = (server: ViteDevServerLike): Promise<GenerationRecord> => {
    if (closed) {
      return Promise.reject(new Error("[uivm:vite] Dev runtime has been closed"));
    }
    if (activeRecord && !activeRecord.retired && activeRecord.generation === generation) {
      return Promise.resolve(activeRecord);
    }
    if (loadPromise && loadPromiseGen === generation) {
      return loadPromise;
    }

    const loadGen = generation;
    let rawLoad: Promise<Record<string, any>>;
    try {
      rawLoad = Promise.resolve(loader(server, options.entry));
    } catch (syncErr) {
      rawLoad = Promise.reject(syncErr);
    }

    const promise: Promise<GenerationRecord> = rawLoad
      .then((mod) => resolveDevEntry(mod, exportName))
      .then(async (entry): Promise<GenerationRecord> => {
        // Stale or closed: immediately self-dispose and NEVER install into activeRecord
        if (closed || loadGen !== generation) {
          await disposeEntry(entry);
          if (closed) {
            throw new Error("[uivm:vite] Dev runtime closed while loading");
          }
          return startLoad(server);
        }

        const record: GenerationRecord = {
          generation: loadGen,
          entry,
          middleware: toNodeHandler(entry.handler),
          retired: false,
          activeLeases: 0,
          drainWaiters: [],
          disposePromise: undefined,
          disposed: false,
        };
        activeRecord = record;
        recordsByGeneration.set(loadGen, record);
        if (loadPromise === promise) {
          loadPromise = undefined;
          loadPromiseGen = undefined;
        }
        return record;
      })
      .catch((err) => {
        if (loadPromise === promise) {
          loadPromise = undefined;
          loadPromiseGen = undefined;
        }
        if (!closed && loadGen !== generation) {
          return startLoad(server);
        }
        throw err;
      });

    loadPromise = promise;
    loadPromiseGen = loadGen;
    return promise;
  };

  return {
    get generation() {
      return generation;
    },
    get closed() {
      return closed;
    },
    get activeGeneration() {
      return activeRecord && !activeRecord.retired ? activeRecord.generation : undefined;
    },
    get currentEntry() {
      return activeRecord && !activeRecord.retired ? activeRecord.entry : undefined;
    },
    activeLeases(targetGen?: number) {
      if (targetGen !== undefined) {
        return recordsByGeneration.get(targetGen)?.activeLeases ?? 0;
      }
      return activeRecord && !activeRecord.retired ? activeRecord.activeLeases : 0;
    },
    async load(server: ViteDevServerLike): Promise<UivmDevServerEntry> {
      const record = await startLoad(server);
      return record.entry;
    },
    async acquireLease(server: ViteDevServerLike): Promise<DevRuntimeLease> {
      while (true) {
        const record = await startLoad(server);
        if (!record.retired && !closed && record.generation === generation) {
          return createLease(record);
        }
        if (closed) {
          throw new Error("[uivm:vite] Dev runtime has been closed");
        }
      }
    },
    tryAcquireLeaseSync(): DevRuntimeLease | undefined {
      if (closed || !activeRecord || activeRecord.retired || activeRecord.generation !== generation) {
        return undefined;
      }
      return createLease(activeRecord);
    },
    invalidate(_reason?: string): Promise<void> {
      generation++;
      const retiring = activeRecord;
      activeRecord = undefined;
      loadPromise = undefined;
      loadPromiseGen = undefined;
      if (!retiring) {
        return Promise.resolve();
      }
      return retireRecord(retiring, false);
    },
    close(): Promise<void> {
      closed = true;
      generation++;
      const current = activeRecord;
      activeRecord = undefined;
      loadPromise = undefined;
      loadPromiseGen = undefined;

      const teardownPromises: Promise<void>[] = [];
      if (current) {
        teardownPromises.push(retireRecord(current, true));
      }
      for (const rec of [...retiringRecords]) {
        teardownPromises.push(retireRecord(rec, true));
      }
      return teardownPromises.length > 0
        ? Promise.all(teardownPromises).then(() => undefined)
        : Promise.resolve();
    },
  };
}

function dispatchWithLease(
  lease: DevRuntimeLease,
  req: NodeIncomingMessageLike,
  res: NodeServerResponseLike,
  next: (err?: unknown) => void,
  awaited = false,
): void {
  let done = false;
  const releaseOnce = () => {
    if (done) return;
    done = true;
    removeListenerCompat(res, "finish", releaseOnce);
    removeListenerCompat(res, "close", releaseOnce);
    removeListenerCompat(res, "error", releaseOnce);
    removeListenerCompat(req, "aborted", releaseOnce);
    lease.release();
  };

  // If the client disconnected or response ended while awaiting acquireLease(),
  // release the lease immediately so it can never leak.
  const resState = res as { writableEnded?: boolean; destroyed?: boolean };
  const reqState = req as { destroyed?: boolean; aborted?: boolean };
  if (
    resState.destroyed ||
    reqState.destroyed ||
    reqState.aborted ||
    (awaited && resState.writableEnded)
  ) {
    releaseOnce();
    return;
  }

  if (typeof res.on === "function") {
    res.on("finish", releaseOnce);
    res.on("close", releaseOnce);
    res.on("error", releaseOnce);
  }
  if (typeof req.on === "function") {
    req.on("aborted", releaseOnce);
  }

  const wrappedNext = (err?: unknown) => {
    releaseOnce();
    next(err);
  };

  try {
    const maybePromise = lease.middleware(req, res, wrappedNext) as unknown;
    if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
      Promise.resolve(maybePromise).catch((err) => {
        releaseOnce();
        next(err);
      });
    }
  } catch (err) {
    releaseOnce();
    next(err);
  }
}

function isServerOnlyImport(
  source: string,
  importer: string | undefined,
  devServerEntry: string | undefined,
  root: string | undefined,
): boolean {
  const cleanSource = source.split(/[?#]/, 1)[0] ?? source;
  for (const pkg of SERVER_ONLY_PACKAGES) {
    if (cleanSource === pkg || cleanSource.startsWith(`${pkg}/`)) {
      return true;
    }
  }
  if (devServerEntry) {
    if (importer && cleanSource.startsWith(".")) {
      const resolved = resolveRelativePosixPath(importer, cleanSource);
      return pathsMatch(resolved, devServerEntry, root, true);
    }
    if (pathsMatch(cleanSource, devServerEntry, root, true)) {
      return true;
    }
  }
  return false;
}

const EXCLUDED_TRANSFORM_QUERY_KEYS = new Set([
  "raw",
  "url",
  "inline",
  "no-inline",
  "worker",
  "sharedworker",
  "wasm",
  "init",
  "commonjs-entry",
  "commonjs-proxy",
  "commonjs-external",
  "commonjs-es-import",
]);

function hasExcludedTransformQuery(id: string): boolean {
  const qIdx = id.indexOf("?");
  if (qIdx < 0) return false;
  const hashIdx = id.indexOf("#", qIdx + 1);
  const query = hashIdx >= 0 ? id.slice(qIdx + 1, hashIdx) : id.slice(qIdx + 1);
  if (!query) return false;
  for (const part of query.split("&")) {
    const eqIdx = part.indexOf("=");
    const key = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).toLowerCase();
    if (EXCLUDED_TRANSFORM_QUERY_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".vite",
  ".turbo",
  "coverage",
  ".cache",
]);

const SCANNABLE_SOURCE_EXTS = [".tsx", ".jsx", ".ts", ".mts", ".js", ".mjs"] as const;

async function discoverProjectSourceFilesOnDisk(
  rootDir: string | undefined,
  extraFilePaths: readonly string[],
): Promise<{ readonly files: Record<string, string>; readonly complete: boolean }> {
  try {
    const [fs, path] = await Promise.all([import("node:fs"), import("node:path")]);
    const files: Record<string, string> = {};
    let scannedRoot = false, complete = true;

    const readIfSource = (filePath: string) => {
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) { complete = false; return; }
        const norm = filePath.replace(/\\/g, "/");
        if (!(norm in files)) {
          files[norm] = fs.readFileSync(filePath, "utf8");
        }
      } catch {
        complete = false;
      }
    };

    const walk = (dir: string, depth: number) => {
      if (depth > 16) { complete = false; return; }
      let entries: import("node:fs").Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        complete = false;
        return;
      }
      for (const entry of entries) {
        if (SKIP_SCAN_DIRS.has(entry.name) || entry.name === ".git") continue;
        if (entry.isSymbolicLink()) { complete = false; continue; }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const lower = entry.name.toLowerCase();
          if (SCANNABLE_SOURCE_EXTS.some((ext) => lower.endsWith(ext))) {
            readIfSource(full);
          }
        }
      }
    };

    if (rootDir && fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory()) {
      walk(rootDir, 0);
      scannedRoot = true;
    }

    for (const fp of extraFilePaths) {
      if (!fp || fp.startsWith("\0") || fp.startsWith("virtual:")) continue;
      readIfSource(fp);
    }

    return { files, complete: complete && scannedRoot && Object.keys(files).length > 0 };
  } catch {
    return { files: {}, complete: false };
  }
}

function invalidateVirtualPlansInGraphs(
  server: ViteDevServerLike | undefined,
  environment: ViteEnvironmentLike | undefined,
): void {
  const graphs = collectModuleGraphs(server, environment);
  const virtualIds = ["\0virtual:uivm/plans", "virtual:uivm/plans"];
  for (const graph of graphs) {
    for (const vid of virtualIds) {
      const mod = graph.getModuleById?.(vid) ?? graph.idToModuleMap?.get(vid);
      if (mod) {
        graph.invalidateModule?.(mod);
      }
    }
  }
}

function hasRegisteredSolidPlugin(plugins: readonly VitePluginMetaLike[] | undefined): boolean {
  if (!plugins) return false;
  return plugins.some(
    (p) => typeof p?.name === "string" && /solid/i.test(p.name) && !/^uivm\b/i.test(p.name),
  );
}

/**
 * Vite plugin configuring SolidJS 2.0 resolve conditions / Solid plugin composition,
 * reactive graph dedupe, generational dev-server HMR runtime + live SSR HTML
 * transformation, `virtual:uivm/*` modules, and `UIVM103` client→server guards.
 */
export function uivmVitePlugin(options?: UivmVitePluginOptions): UivmVitePlugin {
  const devServerOpts = options?.devServer;
  const exportName = devServerOpts?.exportName ?? "default";
  const enableSsrHtml = devServerOpts ? devServerOpts.ssr !== false : false;
  const solidMode = options?.solid ?? "standalone";
  const enableAotTemplates = Boolean(options?.aotTemplates);
  const optimizerOpt = options?.optimizer;

  let currentCommand: "serve" | "build" = "serve";
  let currentIsSsrBuild = false;
  let resolvedRoot: string | undefined;
  let activeServer: ViteDevServerLike | undefined;

  let solidCompilerPromise: Promise<typeof import("@doeixd/uivm-solid-compiler")> | undefined;
  const loadSolidCompiler = () => {
    if (!solidCompilerPromise) {
      solidCompilerPromise = import("@doeixd/uivm-solid-compiler");
    }
    return solidCompilerPromise;
  };

  let plannerCompilerPromise: Promise<typeof import("@doeixd/uivm-planner/compiler")> | undefined;
  const loadPlannerCompiler = () => {
    if (!plannerCompilerPromise) {
      plannerCompilerPromise = import("@doeixd/uivm-planner/compiler");
    }
    return plannerCompilerPromise;
  };

  const runtimeManager = devServerOpts
    ? createDevRuntimeManager({
        entry: devServerOpts.entry,
        exportName,
        ...(devServerOpts.drainTimeoutMs !== undefined
          ? { drainTimeoutMs: devServerOpts.drainTimeoutMs }
          : {}),
      })
    : undefined;

  // Coalesce repeated HMR notifications for a single edit across Vite 6 environments
  // or combined `hotUpdate` + `handleHotUpdate` invocations.
  const hmrTimestampCache = new Map<string, Promise<void>>();
  const sameTurnHmrByFile = new Map<string, Promise<void>>();

  // Track files contributing to `virtual:uivm/plans` so edits invalidate plans across all environments
  const plansWatchedFiles = new Set<string>();
  let discoveryRoot: string | undefined;

  const invalidatePlansIfRelevant = (ctx: ViteHotUpdateContextLike): void => {
    if (!optimizerOpt || plansWatchedFiles.size === 0) return;
    const server = ctx.server ?? activeServer;
    const root = resolvedRoot ?? server?.config?.root;
    // Newly created consumers are absent from the previous scan.
    if (discoveryRoot && normalizePath(ctx.file).startsWith(discoveryRoot) &&
        SCANNABLE_SOURCE_EXTS.some(ext => ctx.file.toLowerCase().endsWith(ext))) {
      invalidateVirtualPlansInGraphs(server, ctx.environment);
      return;
    }
    for (const watched of plansWatchedFiles) {
      if (pathsMatch(ctx.file, watched, root)) {
        invalidateVirtualPlansInGraphs(server, ctx.environment);
        break;
      }
    }
  };

  const handleHotFileUpdate = (ctx: ViteHotUpdateContextLike): Promise<void> | undefined => {
    invalidatePlansIfRelevant(ctx);

    if (!devServerOpts || !runtimeManager) return undefined;
    const server = ctx.server ?? activeServer;
    const root = resolvedRoot ?? server?.config?.root;

    if (
      !isFileRelevantToDevEntry(
        ctx.file,
        devServerOpts.entry,
        devServerOpts.watchFiles,
        ctx.modules,
        server,
        ctx.environment,
        root,
      )
    ) {
      return undefined;
    }

    const normFile = normalizePath(ctx.file);

    // 1. Coalesce by (normalizedFile, timestamp) when Vite supplies a numeric timestamp
    if (typeof ctx.timestamp === "number") {
      const tsKey = `${normFile}@${ctx.timestamp}`;
      const existing = hmrTimestampCache.get(tsKey);
      if (existing) {
        return existing;
      }
      const p = runtimeManager.invalidate(`hmr:${normFile}`);
      if (hmrTimestampCache.size >= 64) {
        const oldestKey = hmrTimestampCache.keys().next().value;
        if (oldestKey !== undefined) hmrTimestampCache.delete(oldestKey);
      }
      hmrTimestampCache.set(tsKey, p);
      return p;
    }

    // 2. Coalesce duplicate notifications for the same file within the same synchronous turn
    const existingSameTurn = sameTurnHmrByFile.get(normFile);
    if (existingSameTurn) {
      return existingSameTurn;
    }
    const p = runtimeManager.invalidate(`hmr:${normFile}`);
    sameTurnHmrByFile.set(normFile, p);
    queueMicrotask(() => {
      if (sameTurnHmrByFile.get(normFile) === p) {
        sameTurnHmrByFile.delete(normFile);
      }
    });
    return p;
  };

  const plugin: UivmVitePlugin = {
    name: "uivm",
    ...(solidMode === "uivm" || enableAotTemplates ? { enforce: "pre" as const } : {}),
    ...(runtimeManager ? { devRuntime: runtimeManager } : {}),

    config(userConfig, env) {
      if (env?.command) {
        currentCommand = env.command;
      }
      if (env?.isSsrBuild !== undefined) {
        currentIsSsrBuild = env.isSsrBuild;
      }

      const dedupe = mergeUnique([
        userConfig?.resolve?.dedupe,
        DEFAULT_DEDUPE,
        options?.dedupe,
      ]);

      const shouldAddBrowser =
        !env?.isSsrBuild &&
        solidMode !== "integrated" &&
        options?.browserConditions !== false;

      if (!shouldAddBrowser) {
        return { resolve: { dedupe } };
      }

      const existingConditions = userConfig?.resolve?.conditions;
      const conditions =
        existingConditions && existingConditions.length > 0
          ? existingConditions.includes("browser")
            ? [...existingConditions]
            : ["browser", ...existingConditions]
          : ["browser", "module", "import", "default"];

      return {
        resolve: {
          conditions,
          dedupe,
        },
      };
    },

    configResolved(resolvedConfig) {
      if (resolvedConfig.command) {
        currentCommand = resolvedConfig.command;
      }
      if (resolvedConfig.root) {
        resolvedRoot = resolvedConfig.root;
      }
      currentIsSsrBuild = Boolean(resolvedConfig.build?.ssr);

      if (solidMode === "integrated" && !hasRegisteredSolidPlugin(resolvedConfig.plugins)) {
        throw new Error(
          '[uivm:vite] `solid: "integrated"` requires a Solid Vite plugin (such as `@solidjs/vite-plugin`) ' +
            "to be registered in your Vite `plugins` array. Install `@solidjs/vite-plugin` and register `solid()` " +
            'alongside `uivmVitePlugin({ solid: "integrated" })`, or omit `solid: "integrated"` for standalone mode.',
        );
      }
    },

    resolveId(source, importer, resolveOpts) {
      if (source.startsWith(VIRTUAL_PREFIX)) {
        const shortName = source.slice(VIRTUAL_PREFIX.length);
        if (
          BUILTIN_VIRTUAL_NAMES.has(shortName) ||
          options?.virtualModules?.[source] !== undefined ||
          options?.virtualModules?.[shortName] !== undefined
        ) {
          return `\0${source}`;
        }
        return undefined;
      }

      if (
        !resolveOpts?.ssr &&
        !currentIsSsrBuild &&
        currentCommand === "build" &&
        isServerOnlyImport(source, importer, devServerOpts?.entry, resolvedRoot)
      ) {
        const severity = options?.diagnostics?.["UIVM103"] ?? "error";
        if (severity !== "off") {
          const message =
            `[uivm:vite] UIVM103: Browser module cannot import server-only entry.\n` +
            `  Import chain: ${importer ?? "<entry>"} -> ${source}\n` +
            `  Move shared contracts to a client-safe module (e.g. uivm.app.ts) or use a per-client factory.`;
          if (severity === "warn") {
            console.warn(message);
          } else {
            throw new Error(message);
          }
        }
      }

      return undefined;
    },

    load(this: VitePluginHookContextLike | void, id, loadOpts) {
      if (!id.startsWith(RESOLVED_VIRTUAL_PREFIX)) {
        return undefined;
      }

      const fullId = id.slice(1);
      const shortName = fullId.slice(VIRTUAL_PREFIX.length);

      // Production builds NEVER ship DevTools — emit a zero-cost no-op stub.
      if (shortName === "devtools" && currentCommand === "build") {
        return DEVTOOLS_PROD_NOOP_STUB;
      }

      const customProvider =
        options?.virtualModules?.[fullId] ?? options?.virtualModules?.[shortName];
      if (customProvider !== undefined) {
        return typeof customProvider === "function" ? customProvider() : customProvider;
      }

      if (shortName === "plans" && optimizerOpt) {
        const optCfg: UivmViteOptimizerOptions =
          typeof optimizerOpt === "object" ? optimizerOpt : {};
        const entry = optCfg.entry ?? options?.app;
        const files = optCfg.files;
        const hookCtx = this;
        if (entry || files) {
          return (async () => {
            const [plannerCompiler, solidCompiler] = await Promise.all([
              loadPlannerCompiler(),
              loadSolidCompiler().catch(() => undefined),
            ]);

            const effectiveRoot = optCfg.rootDir ?? resolvedRoot;
            const resolvedEntry =
              entry ?? (files ? Object.keys(files).sort()[0] : undefined);

            if (!resolvedEntry) {
              return [
                `export const virtualModule = ${JSON.stringify(fullId)};`,
                `export const plans = Object.freeze({});`,
                `export default plans;`,
              ].join("\n");
            }

            const graph = plannerCompiler.analyzeApplication({
              entry: resolvedEntry,
              ...(effectiveRoot ? { rootDir: effectiveRoot } : {}),
              ...(files ? { files } : {}),
            });

            // Derive declared relation fields per view so scalar `.length` is never pruned
            const knownRelations: Record<string, string[]> = {};
            for (const node of graph.nodes) {
              if (node.kind === "view" || node.kind === "derivedView" || node.kind === "derivedValue") {
                knownRelations[node.name] = (node.metadata.includes ?? []).map((i) => i.field);
              }
            }

            const registerWatch = (filePath: string) => {
              if (!filePath || filePath.startsWith("\0") || filePath.startsWith("virtual:")) return;
              plansWatchedFiles.add(filePath);
              if (typeof hookCtx?.addWatchFile === "function") {
                hookCtx.addWatchFile(filePath);
              }
            };

            const analyzedFiles = graph.modules.map((m) => m.filePath);
            for (const fp of analyzedFiles) registerWatch(fp);

            let uiCoverageComplete = false;
            let extractedDemands: readonly import("@doeixd/uivm-planner/compiler").FieldDemand[] = [];

            if (files) {
              for (const fp of Object.keys(files)) registerWatch(fp);
              if (solidCompiler) {
                extractedDemands = solidCompiler.extractProjectFieldDemands(files, {
                  knownRelations,
                });
                uiCoverageComplete = true;
              }
            } else {
              // Disk-based `optimizer: true`: discover UI `.tsx`/`.jsx`/`.ts`/`.js` files under rootDir
              const entryList = Array.isArray(resolvedEntry) ? resolvedEntry : [resolvedEntry];
              const fallbackRoot =
                effectiveRoot ??
                (() => {
                  const first = entryList[0];
                  if (!first) return undefined;
                  const norm = first.replace(/\\/g, "/");
                  const idx = norm.lastIndexOf("/");
                  return idx > 0 ? norm.slice(0, idx) : undefined;
                })();
              discoveryRoot = fallbackRoot ? normalizePath(fallbackRoot).replace(/\/?$/, "/") : undefined;
              const discovered = await discoverProjectSourceFilesOnDisk(fallbackRoot, [
                ...analyzedFiles,
                ...entryList,
              ]);
              for (const fp of Object.keys(discovered.files)) registerWatch(fp);
              if (solidCompiler && discovered.complete) {
                extractedDemands = solidCompiler.extractProjectFieldDemands(discovered.files, {
                  knownRelations,
                });
                uiCoverageComplete = true;
              }
            }

            const externalDemands = [
              ...extractedDemands,
              ...(optCfg.externalDemands ?? []),
            ];

            // Disable field pruning conservatively whenever UI consumer coverage is incomplete
            const optResult = plannerCompiler.optimizeApplication({
              ...optCfg,
              ...(!uiCoverageComplete
                ? { enableProjectionPruning: false, enableRelCountRewrite: false }
                : {}),
              graph,
              externalDemands,
            });
            const isSsrTarget = Boolean(loadOpts?.ssr || currentIsSsrBuild);
            const emittedBundle = isSsrTarget
              ? optResult.bundle
              : plannerCompiler.stripClientCompiledPlanBundle(optResult.bundle, graph);

            const emittedReport = isSsrTarget
              ? optResult.report
              : {
                  protocolVersion: optResult.report.protocolVersion,
                  graphFingerprint: optResult.report.graphFingerprint,
                  totalViews: optResult.report.totalViews,
                  minimalProjectionViews: optResult.report.minimalProjectionViews,
                  totalPrunedColumns: optResult.report.totalPrunedColumns,
                  totalMergedCuts: optResult.report.totalMergedCuts,
                  totalRelCountRewrites: optResult.report.totalRelCountRewrites,
                  estimatedWireSavingsRatio: optResult.report.estimatedWireSavingsRatio,
                };

            return [
              `export const virtualModule = ${JSON.stringify(fullId)};`,
              `export const appEntry = ${JSON.stringify(options?.app ?? null)};`,
              `export const schemaEntry = ${JSON.stringify(options?.schema ?? null)};`,
              `export const target = ${JSON.stringify(isSsrTarget ? "server" : "client")};`,
              `export const plans = Object.freeze(${JSON.stringify(emittedBundle)});`,
              `export const bundle = plans;`,
              `export const report = Object.freeze(${JSON.stringify(emittedReport)});`,
              `export const fieldDemands = Object.freeze(${JSON.stringify(externalDemands)});`,
              `export default plans;`,
            ].join("\n");
          })();
        }
      }

      if (shortName === "devtools") {
        if (options?.devtools?.host === "none") {
          return DEVTOOLS_PROD_NOOP_STUB;
        }
        const host = options?.devtools?.host ?? "overlay";
        const capture = options?.devtools?.capture ?? "metadata";
        const solidBridge =
          options?.devtools?.solid ??
          (solidMode === "integrated" || solidMode === "uivm" ? "auto" : "off");
        return [
          "export const enabled = true;",
          `export const devtoolsConfig = Object.freeze(${JSON.stringify({ host, capture, solid: solidBridge })});`,
          "export function mountDevtools() { return { host: devtoolsConfig.host, enabled: true, unmount() {} }; }",
          "export default { enabled, devtoolsConfig, mountDevtools };",
        ].join("\n");
      }

      if (BUILTIN_VIRTUAL_NAMES.has(shortName)) {
        return [
          `export const virtualModule = ${JSON.stringify(fullId)};`,
          `export const appEntry = ${JSON.stringify(options?.app ?? null)};`,
          `export const schemaEntry = ${JSON.stringify(options?.schema ?? null)};`,
          `export const ${shortName} = Object.freeze({});`,
          `export default ${shortName};`,
        ].join("\n");
      }

      return undefined;
    },
  };

  if (solidMode === "uivm" || enableAotTemplates) {
    plugin.transform = async function (
      this: VitePluginHookContextLike | void,
      code,
      id,
      transformOpts,
    ) {
      if (!id || id.startsWith("\0")) return null;
      if (hasExcludedTransformQuery(id)) return null;

      const cleanId = id.split(/[?#]/, 1)[0] ?? id;
      if (cleanId.includes("/node_modules/") || cleanId.includes("\\node_modules\\")) {
        return null;
      }

      const lower = cleanId.toLowerCase();
      const isJsx = lower.endsWith(".tsx") || lower.endsWith(".jsx");
      const isTsOrJs =
        lower.endsWith(".ts") ||
        lower.endsWith(".mts") ||
        lower.endsWith(".js") ||
        lower.endsWith(".mjs");

      const shouldCompileJsx = solidMode === "uivm" && isJsx;
      const shouldCompileAotTs =
        enableAotTemplates && isTsOrJs && (code.includes("h.") || code.includes("useView("));

      if (!shouldCompileJsx && !shouldCompileAotTs) {
        return null;
      }

      const solidCompiler = await loadSolidCompiler();
      const isSsr = Boolean(transformOpts?.ssr || currentIsSsrBuild);
      const scOpts = options?.solidCompiler;
      const generate = isSsr ? "ssr" : (scOpts?.generate ?? "dom");
      const isDev = currentCommand === "serve";

      const result = solidCompiler.compileSolidModule(code, {
        filename: cleanId,
        generate,
        dev: isDev,
        uivmPasses: scOpts?.uivmPasses ?? true,
        aotTemplates: enableAotTemplates || solidMode === "uivm",
        sourceMap: scOpts?.sourceMap ?? true,
        ...(scOpts?.runtimeImport ? { runtimeImport: scOpts.runtimeImport } : {}),
        ...(scOpts?.solidImport ? { solidImport: scOpts.solidImport } : {}),
        ...(scOpts?.knownViews ? { knownViews: scOpts.knownViews } : {}),
        ...(scOpts?.viewNameMap ? { viewNameMap: scOpts.viewNameMap } : {}),
      });

      // Forward UIVM401–UIVM403 diagnostics via Rollup/Vite `this.error` / `this.warn`
      for (const diag of result.diagnostics) {
        const severity = options?.diagnostics?.[diag.code] ?? diag.severity;
        if (severity === "off") continue;
        const loc = {
          line: diag.sourceSpan.line,
          column: Math.max(0, diag.sourceSpan.column - 1),
        };
        const message =
          `[uivm:solid] ${diag.code}: ${diag.message} ` +
          `(${diag.sourceSpan.file}:${diag.sourceSpan.line}:${diag.sourceSpan.column})\n` +
          `  ${diag.suggestedAction}`;
        if (severity === "error") {
          if (typeof this?.error === "function") {
            this.error({ message, id: cleanId, loc });
          } else {
            throw new Error(message);
          }
        } else if (typeof this?.warn === "function") {
          this.warn({ message, id: cleanId, loc });
        } else if (severity === "warn") {
          console.warn(message);
        }
      }

      if (result.skipped) {
        return null;
      }

      let finalCode = result.code;
      // Do NOT inject empty `import.meta.hot.accept()` (which falsely self-accepts without
      // reconciling live component exports). Only register a non-accepting dispose hook in dev
      // so Vite propagates edits cleanly to importers / full reload.
      if (
        isDev &&
        !isSsr &&
        shouldCompileJsx &&
        scOpts?.hmr !== false &&
        !finalCode.includes("import.meta.hot")
      ) {
        finalCode += "\n/* uivm:hmr-preserve-client-cuts */\nif (import.meta.hot) { import.meta.hot.dispose(() => {}); }\n";
      }

      return {
        code: finalCode,
        map: result.map,
      };
    };
  }

  if (optimizerOpt && !devServerOpts) {
    plugin.configureServer = (server) => {
      activeServer = server;
      if (server.config?.root && !resolvedRoot) {
        resolvedRoot = server.config.root;
      }
    };
    plugin.handleHotUpdate = (ctx) => handleHotFileUpdate(ctx);
    plugin.hotUpdate = (ctx) => handleHotFileUpdate(ctx);
  }

  if (devServerOpts && runtimeManager) {
    plugin.configureServer = (server) => {
      activeServer = server;
      if (server.config?.root && !resolvedRoot) {
        resolvedRoot = server.config.root;
      }

      server.middlewares.use((req, res, next) => {
        const syncLease = runtimeManager.tryAcquireLeaseSync();
        if (syncLease) {
          dispatchWithLease(syncLease, req, res, next);
          return;
        }
        runtimeManager
          .acquireLease(server)
          .then((lease) => {
            dispatchWithLease(lease, req, res, next, true);
          })
          .catch((err) => {
            if (err instanceof Error) server.ssrFixStacktrace?.(err);
            next(err);
          });
      });

      server.httpServer?.once("close", () => {
        void runtimeManager.close();
      });
    };

    plugin.handleHotUpdate = (ctx) => handleHotFileUpdate(ctx);
    plugin.hotUpdate = (ctx) => handleHotFileUpdate(ctx);

    if (enableSsrHtml) {
      plugin.transformIndexHtml = async (html, ctx) => {
        const server = ctx?.server ?? activeServer;
        if (!server) return html;
        let lease: DevRuntimeLease | undefined;
        try {
          lease = await runtimeManager.acquireLease(server);
          const { entry } = lease;
          if (!entry.ssr) return html;
          const url = ctx?.originalUrl ?? ctx?.path ?? "/";
          const session = entry.getSession ? await entry.getSession(ctx?.req) : undefined;
          const extra = entry.getExtra ? await entry.getExtra(ctx?.req) : undefined;
          const result = await entry.ssr.render(entry.handler.server, url, {
            ...(session !== undefined ? { session } : {}),
            ...(extra !== undefined ? { extra } : {}),
          });
          if (result.kind === "redirect") {
            return html;
          }
          return entry.ssr.injectTemplate(html, result);
        } catch (err) {
          if (err instanceof Error) server.ssrFixStacktrace?.(err);
          console.warn("[uivm:vite] SSR transformIndexHtml fallback:", err);
          return html;
        } finally {
          lease?.release();
        }
      };
    }
  }

  return plugin;
}
