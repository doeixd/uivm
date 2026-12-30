/**
 * Type-safe, bidirectional URL (path params + query params) <-> `localSingleton`
 * synchronization for `@doeixd/uivm`.
 *
 * Because route & filter state are genuine TanStack DB `localSingleton` tables,
 * binding them with `defineUrlState` + `syncUrlTable` seamlessly drives:
 * - Browser URL bar, deep links, reload, and Back/Forward (`popstate`)
 * - Parameterized server cut updates (`paramEpoch`) & client joins/filters
 * - Isomorphic SSR URL parsing (`urlState.parse(req.url)`) with zero duplicate regexes
 */
import { Schema } from "@doeixd/uivm-core";
import type { IvmClient, SingletonHandle } from "./client.js";
import { getSingletonMeta, type LocalSingleton } from "./query.js";

// ---------------------------------------------------------------------------
// Typed URL query parameter codecs
// ---------------------------------------------------------------------------

export interface UrlParamCodec<T> {
  /** Optional query param name override (defaults to the field key on the singleton). */
  readonly key?: string;
  /** Default value used when param is absent or invalid (and omitted from URL on encode for clean URLs). */
  readonly defaultValue: T;
  /** Parse raw URL query string value(s) into `T`. */
  decode(raw: string | null, all: readonly string[]): T;
  /** Serialize `T` to query param value(s), or `null` to omit from URL. */
  encode(value: T): string | readonly string[] | null;
  /** Optional equality check for default elision (defaults to `Object.is` / array element compare). */
  equals?(a: T, b: T): boolean;
}

export interface UrlParamOptions {
  readonly key?: string;
}

const sameEncoded = <T>(codec: UrlParamCodec<T>, a: T, b: T): boolean => {
  if (codec.equals) return codec.equals(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  }
  return Object.is(a, b);
};

export const urlParam = {
  string(defaultValue = "", options?: UrlParamOptions): UrlParamCodec<string> {
    return {
      ...(options?.key ? { key: options.key } : {}),
      defaultValue,
      decode: (raw) => (raw === null ? defaultValue : raw),
      encode: (value) => (value === defaultValue ? null : value),
    };
  },

  number(defaultValue = 0, options?: UrlParamOptions): UrlParamCodec<number> {
    return {
      ...(options?.key ? { key: options.key } : {}),
      defaultValue,
      decode: (raw) => {
        if (raw === null || raw.trim() === "") return defaultValue;
        const n = Number(raw);
        return Number.isFinite(n) ? n : defaultValue;
      },
      encode: (value) => (Object.is(value, defaultValue) || !Number.isFinite(value) ? null : String(value)),
    };
  },

  boolean(defaultValue = false, options?: UrlParamOptions): UrlParamCodec<boolean> {
    return {
      ...(options?.key ? { key: options.key } : {}),
      defaultValue,
      decode: (raw) => {
        if (raw === null) return defaultValue;
        const lower = raw.toLowerCase();
        if (lower === "true" || lower === "1" || lower === "") return true;
        if (lower === "false" || lower === "0") return false;
        return defaultValue;
      },
      encode: (value) => (value === defaultValue ? null : value ? "true" : "false"),
    };
  },

  enum<const Values extends readonly [string, ...string[]]>(
    values: Values,
    defaultValue: Values[number],
    options?: UrlParamOptions,
  ): UrlParamCodec<Values[number]> {
    const allowed = new Set<string>(values);
    return {
      ...(options?.key ? { key: options.key } : {}),
      defaultValue,
      decode: (raw) => (raw !== null && allowed.has(raw) ? (raw as Values[number]) : defaultValue),
      encode: (value) => (value === defaultValue ? null : value),
    };
  },

  array<T extends string | number>(
    item: UrlParamCodec<T>,
    defaultValue: readonly T[] = [],
    options?: UrlParamOptions,
  ): UrlParamCodec<readonly T[]> {
    return {
      ...(options?.key ? { key: options.key } : {}),
      defaultValue,
      decode: (_raw, all) => (all.length === 0 ? defaultValue : all.map((v) => item.decode(v, [v]))),
      encode: (value) => {
        if (value.length === defaultValue.length && value.every((v, i) => Object.is(v, defaultValue[i]))) {
          return null;
        }
        return value.map((v) => String(v));
      },
    };
  },

  /**
   * Adapts any Effect `Schema` (e.g. `Schema.NumberFromString`, `Schema.Literals(...)`,
   * `Schema.String.pipe(Schema.check(...))`) into a type-safe URL query param codec.
   */
  schema<T>(
    schema: Schema.Codec<T, string, never, never>,
    defaultValue: T,
    options?: UrlParamOptions,
  ): UrlParamCodec<T> {
    const decodeSync = Schema.decodeUnknownSync(schema as any);
    const encodeSync = Schema.encodeSync(schema as any);
    return {
      ...(options?.key ? { key: options.key } : {}),
      defaultValue,
      decode: (raw) => {
        if (raw === null) return defaultValue;
        try {
          return decodeSync(raw) as T;
        } catch {
          return defaultValue;
        }
      },
      encode: (value) => {
        if (Object.is(value, defaultValue)) return null;
        try {
          const out = encodeSync(value);
          return typeof out === "string" ? out : String(out);
        } catch {
          return null;
        }
      },
    };
  },
} as const;

// ---------------------------------------------------------------------------
// Path pattern compiler (`/projects/:projectId/issues/:issueId`)
// ---------------------------------------------------------------------------

export interface UrlRoutePattern<State extends object> {
  /** Express/URLPattern-style path template with `:param` segments (e.g. `"/projects/:projectId/issues/:issueId"`). */
  readonly pattern: string;
  /** Fixed singleton fields associated with this route (e.g. `{ page: "issueDetail" }`). */
  readonly fixed?: Partial<State>;
  /** Optional guard to disambiguate formatting when multiple patterns share `fixed` fields. */
  readonly when?: (state: Readonly<State>) => boolean;
}

interface CompiledRoute<State extends object> {
  readonly spec: UrlRoutePattern<State>;
  readonly segments: ReadonlyArray<{ readonly param?: string; readonly literal?: string }>;
  readonly paramNames: readonly string[];
  readonly regex: RegExp;
}

function normalizePathname(raw: string): string {
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.length === 0 ? "/" : trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function compileRoute<State extends object>(spec: UrlRoutePattern<State>): CompiledRoute<State> {
  const clean = normalizePathname(spec.pattern);
  if (clean === "/") {
    return { spec, segments: [], paramNames: [], regex: /^\/$/ };
  }
  const parts = clean.slice(1).split("/");
  const segments: Array<{ readonly param?: string; readonly literal?: string }> = [];
  const paramNames: string[] = [];
  const regexParts: string[] = [];

  for (const part of parts) {
    if (part.startsWith(":") && part.length > 1) {
      const name = part.slice(1);
      segments.push({ param: name });
      paramNames.push(name);
      regexParts.push("([^/]+)");
    } else {
      segments.push({ literal: part });
      regexParts.push(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
  }
  return {
    spec,
    segments,
    paramNames,
    regex: new RegExp(`^/${regexParts.join("/")}$`),
  };
}

// ---------------------------------------------------------------------------
// Isomorphic `defineUrlState` (shared between SSR server & browser client!)
// ---------------------------------------------------------------------------

export type QueryCodecMap<State extends object> = {
  readonly [K in keyof State]?: UrlParamCodec<State[K]>;
};

export interface UrlStateConfig<State extends object> {
  /** Optional ordered path route patterns (most specific first) mapped to fields of `State`. */
  readonly routes?: readonly UrlRoutePattern<State>[];
  /** Optional typed query parameter codecs mapped to fields of `State`. */
  readonly query?: QueryCodecMap<State>;
  /** Default history mode on local state writes (`"push"` for routes, `"replace"` for filters). Defaults to `"replace"`. */
  readonly history?: "push" | "replace";
  /** Optional per-field history override (e.g. `{ search: "replace", status: "push" }`). */
  readonly fieldHistory?: Partial<Record<keyof State, "push" | "replace">>;
  /** Optional base path prefix (e.g. `"/app"`). */
  readonly basePath?: string;
}

export interface UrlStateDef<State extends object> {
  readonly table: LocalSingleton<State>;
  readonly config: UrlStateConfig<State>;
  /** Parse a pathname or full URL into a complete `State` (falling back to singleton initial values). */
  parse(urlOrPath: string): State;
  /** Build a relative href (`pathname + ?search`) for a state (preserving unrelated query params from `baseUrl`). */
  format(state: Readonly<State>, baseUrl?: string): string;
}

function parseUrlParts(input: string): { pathname: string; searchParams: URLSearchParams; hash: string } {
  const url = new URL(input, "http://uivm.local");
  return {
    pathname: normalizePathname(url.pathname),
    searchParams: url.searchParams,
    hash: url.hash,
  };
}

/**
 * Declares an isomorphic, strictly typed URL binding for a `localSingleton` table.
 * Share this definition between SSR (`urlState.parse(req.url)`) and the browser
 * (`syncUrlTable(client, urlState)`).
 */
export function defineUrlState<State extends object>(
  table: LocalSingleton<State>,
  config: UrlStateConfig<State>,
): UrlStateDef<State> {
  const { initial } = getSingletonMeta(table);
  const compiledRoutes = (config.routes ?? []).map(compileRoute);
  const queryEntries = Object.entries(config.query ?? {}) as Array<[keyof State & string, UrlParamCodec<any>]>;
  const basePath = config.basePath ? normalizePathname(config.basePath) : "";

  const stripBase = (pathname: string): string => {
    if (!basePath || basePath === "/") return pathname;
    if (pathname === basePath) return "/";
    if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
    return pathname;
  };

  const withBase = (pathname: string): string => {
    if (!basePath || basePath === "/") return pathname;
    return pathname === "/" ? basePath : `${basePath}${pathname}`;
  };

  const parse = (urlOrPath: string): State => {
    const { pathname: rawPath, searchParams } = parseUrlParts(urlOrPath);
    const pathname = stripBase(rawPath);
    const next: Record<string, unknown> = { ...(initial as Record<string, unknown>) };

    // 1. Match path route patterns (first match wins)
    if (compiledRoutes.length > 0) {
      for (const route of compiledRoutes) {
        const match = route.regex.exec(pathname);
        if (!match) continue;
        if (route.spec.fixed) Object.assign(next, route.spec.fixed);
        for (let i = 0; i < route.paramNames.length; i++) {
          const rawVal = match[i + 1];
          if (rawVal !== undefined) {
            try {
              next[route.paramNames[i]!] = decodeURIComponent(rawVal);
            } catch {
              next[route.paramNames[i]!] = rawVal;
            }
          }
        }
        break;
      }
    }

    // 2. Decode query parameters
    for (const [field, codec] of queryEntries) {
      const paramKey = codec.key ?? field;
      const all = searchParams.getAll(paramKey);
      const raw = all.length > 0 ? all[0]! : null;
      next[field] = codec.decode(raw, all);
    }

    return next as State;
  };

  const format = (state: Readonly<State>, baseUrl = "/"): string => {
    const base = parseUrlParts(baseUrl);
    let pathname = base.pathname;
    const params = new URLSearchParams(base.searchParams);

    // 1. Format pathname if routes are configured
    if (compiledRoutes.length > 0) {
      const rec = state as Record<string, unknown>;
      for (const route of compiledRoutes) {
        if (route.spec.when && !route.spec.when(state)) continue;
        let fixedMatch = true;
        if (route.spec.fixed) {
          for (const [k, v] of Object.entries(route.spec.fixed)) {
            if (!Object.is(rec[k], v)) {
              fixedMatch = false;
              break;
            }
          }
        }
        if (!fixedMatch) continue;

        let paramsPresent = true;
        const parts: string[] = [];
        for (const seg of route.segments) {
          if (seg.literal !== undefined) {
            parts.push(seg.literal);
          } else if (seg.param !== undefined) {
            const val = rec[seg.param];
            if (val === undefined || val === null || String(val) === "") {
              paramsPresent = false;
              break;
            }
            parts.push(encodeURIComponent(String(val)));
          }
        }
        if (!paramsPresent) continue;
        pathname = withBase(parts.length === 0 ? "/" : `/${parts.join("/")}`);
        break;
      }
    }

    // 2. Update only the query keys owned by this UrlStateDef (preserves foreign query params!)
    const rec = state as Record<string, unknown>;
    for (const [field, codec] of queryEntries) {
      const paramKey = codec.key ?? field;
      params.delete(paramKey);
      const val = rec[field];
      if (sameEncoded(codec, val, codec.defaultValue)) continue;
      const encoded = codec.encode(val);
      if (encoded === null) continue;
      if (Array.isArray(encoded)) {
        for (const item of encoded) params.append(paramKey, item);
      } else {
        params.set(paramKey, String(encoded));
      }
    }

    const qs = params.toString();
    return `${pathname}${qs ? `?${qs}` : ""}${base.hash}`;
  };

  return { table, config, parse, format };
}

// ---------------------------------------------------------------------------
// Pluggable URL adapter (browser History API or in-memory adapter for tests/SSR)
// ---------------------------------------------------------------------------

export interface UrlAdapter {
  getUrl(): string;
  push(url: string): void;
  replace(url: string): void;
  subscribe(listener: (url: string) => void): () => void;
}

export function createBrowserUrlAdapter(): UrlAdapter {
  const currentUrl = () =>
    typeof window !== "undefined"
      ? `${window.location.pathname}${window.location.search}${window.location.hash}`
      : "/";
  return {
    getUrl: currentUrl,
    push(url) {
      if (typeof window !== "undefined" && window.history?.pushState) {
        if (currentUrl() !== url) window.history.pushState(null, "", url);
      }
    },
    replace(url) {
      if (typeof window !== "undefined" && window.history?.replaceState) {
        if (currentUrl() !== url) window.history.replaceState(null, "", url);
      }
    },
    subscribe(listener) {
      if (typeof window === "undefined") return () => {};
      const onPop = () => listener(currentUrl());
      window.addEventListener("popstate", onPop);
      return () => window.removeEventListener("popstate", onPop);
    },
  };
}

export interface MemoryUrlAdapter extends UrlAdapter {
  readonly history: readonly string[];
  readonly index: number;
  back(): void;
  forward(): void;
}

export function createMemoryUrlAdapter(initialUrl = "/"): MemoryUrlAdapter {
  const stack: string[] = [initialUrl];
  let idx = 0;
  const listeners = new Set<(url: string) => void>();

  const notify = () => {
    const url = stack[idx]!;
    for (const l of [...listeners]) l(url);
  };

  return {
    get history() {
      return [...stack];
    },
    get index() {
      return idx;
    },
    getUrl: () => stack[idx]!,
    push(url) {
      if (stack[idx] === url) return;
      stack.splice(idx + 1);
      stack.push(url);
      idx = stack.length - 1;
    },
    replace(url) {
      stack[idx] = url;
    },
    back() {
      if (idx > 0) {
        idx--;
        notify();
      }
    },
    forward() {
      if (idx < stack.length - 1) {
        idx++;
        notify();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// ---------------------------------------------------------------------------
// `syncUrlTable`: two-way sync between a `localSingleton` and the URL!
// ---------------------------------------------------------------------------

export interface SyncUrlTableOptions {
  /** Custom URL adapter (defaults to browser `window.location` + `History` API). */
  readonly adapter?: UrlAdapter;
  /** Hydrate the singleton immediately from the current URL. Defaults to `true`. */
  readonly hydrateOnInit?: boolean;
  /** Subscribe directly to adapter `popstate` events. Defaults to `true`. */
  readonly subscribeToAdapter?: boolean;
  /** Optional hook invoked whenever this sync writes a new URL to `adapter` (used by `defineRouter` to keep `router.current()`/`query()` in sync). */
  readonly onUrlChange?: (url: string) => void;
}

export interface UrlTableSyncHandle<State extends object> {
  readonly singleton: SingletonHandle<State>;
  /** Build a formatted URL for a full or partial state update. */
  href(next: Partial<State>): string;
  /** Update the singleton & URL with an explicit `"push"` or `"replace"` mode. */
  navigate(next: Partial<State>, options?: { readonly history?: "push" | "replace" }): void;
  /** Re-parse `url` (defaults to current adapter URL) into the singleton immediately (used by router programmatic navigation). */
  syncFromUrl(url?: string): void;
  /** Stop listening to singleton changes and `popstate`. */
  dispose(): void;
}

function shallowEqualObj(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    const av = a[k];
    const bv = b[k];
    if (Array.isArray(av) && Array.isArray(bv)) {
      if (av.length !== bv.length || !av.every((v, i) => Object.is(v, bv[i]))) return false;
    } else if (!Object.is(av, bv)) {
      return false;
    }
  }
  return true;
}

/**
 * Bidirectionally synchronizes a `localSingleton` table with URL path params
 * and/or query params (`defineUrlState`).
 *
 * - On startup: parses the current URL into the `localSingleton` synchronously.
 * - On `client.db.<table>.set(...)`: updates the URL (`pushState`/`replaceState`) automatically.
 * - On browser Back/Forward (`popstate`): updates the `localSingleton` automatically,
 *   driving TanStack DB queries and server cut params with zero extra plumbing.
 */
export function syncUrlTable<State extends object>(
  client: IvmClient,
  urlState: UrlStateDef<State>,
  options: SyncUrlTableOptions = {},
): UrlTableSyncHandle<State> {
  const adapter = options.adapter ?? createBrowserUrlAdapter();
  const singleton = client.singleton(urlState.table);
  const defaultHistory = urlState.config.history ?? "replace";
  const fieldHistory = urlState.config.fieldHistory;

  let applyingFromUrl = false;
  let pendingHistoryMode: "push" | "replace" | undefined;
  let lastState: Readonly<State> = singleton.get();
  let disposed = false;

  const applyUrlToSingleton = (url: string) => {
    if (disposed) return;
    const parsed = urlState.parse(url);
    const current = singleton.get();
    if (shallowEqualObj(parsed as Record<string, unknown>, current as Record<string, unknown>)) {
      lastState = current;
      return;
    }
    applyingFromUrl = true;
    try {
      singleton.replace(parsed);
      lastState = singleton.get();
    } finally {
      applyingFromUrl = false;
    }
  };

  if (options.hydrateOnInit !== false) {
    applyUrlToSingleton(adapter.getUrl());
  }

  const chooseHistoryMode = (prev: Readonly<State>, next: Readonly<State>): "push" | "replace" => {
    if (pendingHistoryMode) return pendingHistoryMode;
    if (fieldHistory) {
      let sawPush = false;
      let sawReplace = false;
      for (const [k, mode] of Object.entries(fieldHistory) as Array<
        [keyof State, "push" | "replace" | undefined]
      >) {
        if (!mode) continue;
        if (!Object.is(prev[k], next[k])) {
          if (mode === "push") sawPush = true;
          else sawReplace = true;
        }
      }
      if (sawPush) return "push";
      if (sawReplace) return "replace";
    }
    return defaultHistory;
  };

  const unsubSingleton = singleton.subscribe((next) => {
    if (disposed || applyingFromUrl) return;
    const prev = lastState;
    lastState = next;
    const currentUrl = adapter.getUrl();
    const targetUrl = urlState.format(next, currentUrl);
    if (targetUrl === currentUrl) return;
    const mode = chooseHistoryMode(prev, next);
    if (mode === "push") adapter.push(targetUrl);
    else adapter.replace(targetUrl);
    options.onUrlChange?.(targetUrl);
  });

  const unsubUrl =
    options.subscribeToAdapter === false
      ? () => {}
      : adapter.subscribe((url) => applyUrlToSingleton(url));

  return {
    singleton,
    href(partial) {
      const merged = { ...singleton.get(), ...partial } as State;
      return urlState.format(merged, adapter.getUrl());
    },
    navigate(partial, navOpts) {
      const prevMode = pendingHistoryMode;
      pendingHistoryMode = navOpts?.history;
      try {
        singleton.set(partial);
      } finally {
        pendingHistoryMode = prevMode;
      }
    },
    syncFromUrl(url?: string) {
      applyUrlToSingleton(url ?? adapter.getUrl());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubSingleton();
      unsubUrl();
    },
  };
}
