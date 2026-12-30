import { Schema } from "@doeixd/uivm/core";
import { defineAction } from "@doeixd/uivm/client";

/**
 * Typed non-CRUD server action multiplexed over `@doeixd/uivm`'s active transport
 * (replaces ad-hoc `fetch("/api/uivm/role")` with schema validation + DevTools visibility).
 */
export const switchRoleAction = defineAction({
  name: "demo.switchRole",
  input: Schema.Struct({
    role: Schema.Literals(["admin", "member"]),
  }),
  output: Schema.Struct({
    role: Schema.Literals(["admin", "member"]),
  }),
});

/**
 * Toggle artificial server-side API latency (ms) to observe UIVM progressive
 * transitions, skeletons, optimistic writes, and paginated `loadMore` streaming.
 */
export const setApiDelayAction = defineAction({
  name: "demo.setApiDelay",
  input: Schema.Struct({
    delayMs: Schema.Number,
  }),
  output: Schema.Struct({
    delayMs: Schema.Number,
  }),
});
