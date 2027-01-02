import type { CutPlan } from "@doeixd/uivm-planner/client";
import { recommendRead, type Evidence } from "./read-trace.js";

/** Passive decision for the current client.coverage snapshot. Pass the target
 * plan to classify includes and ordered windows. No revision or write authority
 * follows from coverage. Recompute after any asynchronous boundary. */
export function planRead<F extends string = string>(evidence: Evidence<F>, plan?: CutPlan) {
  const decision = recommendRead(evidence);
  const { state, source, fields = [], missing } = evidence;
  const adopted = decision.action === "adopt";
  const joined = decision.action === "join";
  const { confirmed } = decision;
  const displayable = source !== "none" && (state === "complete" || state === "partial");
  const sides = plan ? [plan.server, plan.client] : [];
  return {
    ...decision,
    display: {
      membership: adopted && state === "empty" ? "empty" : confirmed ? "confirmed" :
        displayable ? "preview" : "unknown",
      fields: displayable ? fields.filter(f => !missing.includes(f)) : [],
    },
    gaps: {
      // A preview can contain every column while still lacking membership proof.
      membership: !confirmed,
      relations: confirmed ? [] : sides.flatMap(s => s.includes.map(i => i.field)),
      orderedWindow: !adopted && sides.some(s => s.orderBy.length || s.limit),
    },
    editorReady: confirmed && state !== "empty" && evidence.editable === true,
    owner: joined ? "pending" : adopted ? "active" : "none",
    // A batch supplies a snapshot, never the ongoing exact subscription.
    request: joined || adopted ? "none" : "exact",
  } as const;
}

export type ReadDecision<F extends string = string> = ReturnType<typeof planRead<F>>;
