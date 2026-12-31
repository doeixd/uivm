import type { CollectionConfig, DbClient, SyncConfig } from "@tanstack/db";
import { openMirror, type MirrorOptions } from "./mirror-store.js";

export type { MirrorOptions } from "./mirror-store.js";
export type { StorageLike } from "./sync.js";
export * from "./route-data.js";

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
        // DbClient applies initialData and SSR chunks before starting sync.
        if (collection.status !== "ready" && !collection.base.size) {
          mirror.read(data => {
            const chunk = data as Parameters<DbClient["applyCollectionChunk"]>[0];
            if (chunk.collectionId === collection.id && Array.isArray(chunk.rows)) {
              client.applyCollectionChunk({ collectionId: collection.id, rows: chunk.rows });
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
          const result = source.sync({
            ...ctx,
            commit(signal) {
              const receipt = ctx.commit(signal);
              if (receipt === true) schedule();
              else void receipt.then(schedule, () => {});
              return receipt;
            },
          });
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
