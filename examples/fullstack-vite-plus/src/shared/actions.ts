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
