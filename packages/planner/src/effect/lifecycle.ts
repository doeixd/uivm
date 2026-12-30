import { Deferred, Effect, Scope } from "effect";
import type { ClientMessage } from "../transport.js";

/** Coalesce overlapping attempts and interrupt acquisition on close or scope exit. */
export function reconnectLoop(parent: Scope.Scope, start: Effect.Effect<void>) {
  const stopped = Deferred.makeUnsafe<void>();
  let starting = false;
  return {
    stop() {
      Deferred.doneUnsafe(stopped, Effect.void);
    },
    reconnect(onStart: () => void) {
      if (starting || Deferred.isDoneUnsafe(stopped)) return;
      starting = true;
      onStart();
      const task = Effect.raceFirst(start, Deferred.await(stopped)).pipe(
        Effect.ensuring(Effect.sync(() => { starting = false; })),
      );
      Effect.runFork(Effect.forkIn(task, parent));
    },
  };
}

/** Keep unsent work visible even after Stream.fromQueue has pulled a batch. */
export class PendingWrites {
  private readonly pending = new Set<{ readonly message: ClientMessage }>();

  add(message: ClientMessage) {
    const packet = { kind: "message" as const, message };
    this.pending.add(packet);
    return packet;
  }

  finish(packet: { readonly message: ClientMessage }) {
    return this.pending.delete(packet);
  }

  failAll(fail: (message: ClientMessage, error: unknown) => void, error: unknown) {
    for (const packet of [...this.pending]) {
      if (this.finish(packet)) fail(packet.message, error);
    }
  }
}
