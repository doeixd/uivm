import type { CollectionConfig, DbClient, SyncConfig } from "@tanstack/db";
import { openMirror, type MirrorOptions } from "./mirror-store.js";

export type { MirrorOptions } from "./mirror-store.js";
export type { StorageLike } from "./sync.js";
export * from "./route-data.js";
export * from "./route-storage.js";
export * from "./route-deltas.js";

/** Decorate the factory passed to TanStack DB's collectionOptions(id, factory).
 * A seed is a preview. The adapter still owns readiness and must replace stale
 * rows with begin({snapshot:true}), truncate(), or explicit deletes. */
export function withCollectionMirror<C extends CollectionConfig<any, any, any, any>>(
  factory: (client: DbClient) => C,
  options: MirrorOptions,
): (client: DbClient) => C {
  return client => {
    const config = factory(client);
    const source = config.sync;
    const sync: SyncConfig = {
      ...source,
      sync(ctx) {
        const mirror = openMirror(options);
        if (!mirror.enabled) return source.sync(ctx);
        const { collection } = ctx;
        let restored = false;
        // DbClient applies initialData and SSR chunks before starting sync.
        if (collection.status !== "ready" && !collection.base.size) {
          mirror.read(data => {
            const chunk = data as Parameters<DbClient["applyCollectionChunk"]>[0];
            if (chunk.collectionId === collection.id && Array.isArray(chunk.rows)) {
              client.applyCollectionChunk({ collectionId: collection.id, rows: chunk.rows });
              restored = true;
            }
          });
        }
        let disposed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const win = typeof window === "undefined" ? undefined : window;
        function flush() {
          if (timer === undefined) return;
          clearTimeout(timer);
          timer = undefined;
          const rows = Array.from(collection.base, ([key, value]) => ({ key, value }));
          mirror.write({ collectionId: collection.id, rows });
        }
        function schedule() {
          if (!disposed && timer === undefined) timer = setTimeout(flush, options.writeDelayMs ?? 750);
        }
        function close() {
          disposed = true;
          win?.removeEventListener("pagehide", flush);
          flush();
        }
        try {
          // localOnly inserts its defaults synchronously before markReady.
          // An empty saved collection is also a complete seed (all rows deleted).
          // TanStack's localStorage provider also has acceptMutations, but
          // owns its own storage and must always deliver its initial snapshot.
          let skipDefaults = (restored || collection.base.size > 0) &&
            config.startSync === true && config.gcTime === 0 &&
            typeof config.utils?.acceptMutations === "function" && !config.utils.clearStorage;
          const result = source.sync({
            ...ctx,
            write(change) {
              if (skipDefaults) return;
              return ctx.write(change);
            },
            commit(signal) {
              const receipt = ctx.commit(signal);
              if (skipDefaults && restored) return receipt;
              if (receipt === true) schedule();
              else void receipt.then(schedule, () => {});
              return receipt;
            },
          });
          skipDefaults = false;
          win?.addEventListener("pagehide", flush);
          const hooks = typeof result === "function" ? { cleanup: result } : result;
          return { ...hooks, cleanup() { close(); return hooks?.cleanup?.(); } };
        } catch (error) {
          close();
          throw error;
        }
      },
    };
    return { ...config, sync };
  };
}
