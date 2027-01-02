import type { IvmClient } from "@doeixd/uivm/client";
import { type createRouteResumeClient, normalizedIndexedDBRouteStorage } from "@doeixd/uivm/pipeline";
import {
  indexedDBRouteStorage, memoryRouteStorage, persistRouteDeltas,
  type RouteStorage, type StoredRoute,
} from "@doeixd/uivm/persistence";

// Only used when IndexedDB fails. Keep a marker even on quota errors so a
// subsequent reload cannot resurrect an older IndexedDB snapshot.
function sessionRoutes(key: string): RouteStorage {
  const memory = memoryRouteStorage();
  return {
    async read(namespace) {
      try {
        const entries: StoredRoute[] = JSON.parse(sessionStorage.getItem(key) ?? "[]");
        await memory.apply(namespace, entries.map(({ record, rows }) => ({
          type: "replace", route: JSON.stringify([record.view, record.paramsKey]),
          record, puts: rows, deletes: [],
        })));
        return await memory.read(namespace);
      } catch {
        await memory.clear(namespace);
        return [];
      }
    },
    async apply(namespace, changes) {
      await memory.apply(namespace, changes);
      sessionStorage.setItem(key, JSON.stringify(await memory.read(namespace)));
    },
    async clear(namespace) {
      await memory.clear(namespace);
      sessionStorage.setItem(key, "[]");
    },
  };
}

export function bindPulseCache(client: IvmClient, tab: string, restore: boolean,
  primary = import.meta.env.VITE_NORMALIZED_ROUTES === "true" ||
    (import.meta.env.MODE === "benchmark" && sessionStorage.getItem("pulse:normalized") === "true")
    ? normalizedIndexedDBRouteStorage("pulse-route-data-v3") : indexedDBRouteStorage(),
  resume?: ReturnType<typeof createRouteResumeClient>) {
  // The demo role controls deletes only. Bump this scope if read permissions change.
  const key = `pulse:reload:v2:public:${tab}`;
  let fallback = false;
  try { fallback = sessionStorage.getItem(key) !== null; } catch { /* IndexedDB may still work. */ }
  let stopped = false;
  const off = client.subscribeEvents(event => {
    if (event.type === "session:reset") {
      stopped = true;
      resume?.clear();
      off();
    }
  });
  function bind() {
    const storage = fallback ? sessionRoutes(key) : primary;
    return persistRouteDeltas(client, {
      key, scope: JSON.stringify(["pulse", tab, "public"]), version: 2,
      adapter: restore && resume ? resume.storage(storage) : storage,
      views: ["allProjects", "activeProject", "projectStats", "projectIssues",
        "issueCommentCounts", "projectIssueIndex", "issueDetail", "issueBody", "issueDiscussion"],
      includeWarm: true, restore, ttlMs: 86_400_000,
      maxEntries: fallback ? 64 : 512,
      maxBytes: (fallback ? 2 : 10) * 1024 * 1024,
      onError() {
        if (stopped || fallback) return;
        fallback = true;
        try { sessionStorage.setItem(key, "[]"); } catch { /* Storage disabled. */ }
        // Start a new baseline. A delta from the failed store may omit unchanged rows.
        cache.dispose();
        cache = bind();
        void cache.flush();
      },
    });
  }
  let cache = bind();
  return {
    async flush() {
      const current = cache;
      await current.flush();
      if (cache !== current) await cache.flush();
    },
    dispose() {
      stopped = true;
      off();
      cache.dispose();
    },
  };
}
