import { AsyncResult, Option, clock, type Entry } from "@doeixd/uivm-core";
import type { ServerMessage, ServerTransportRouting, Transport } from "./transport.js";

/** Internal well-known symbol exposing server-side multi-client connection & session routing on a Transport. */
export const TRANSPORT_ROUTING: unique symbol = /*#__PURE__*/ Symbol.for(
  "uivm.transportRouting",
) as never;

export function getTransportRouting(
  transport: Transport | undefined,
): ServerTransportRouting | undefined {
  if (!transport) return undefined;
  return (transport as unknown as Record<symbol, ServerTransportRouting | undefined>)[
    TRANSPORT_ROUTING
  ];
}

/**
 * Report failed controls, mutations and actions through the same correlation
 * fields used by the client when handling server responses.
 */
export function createPostFailureFrame(
  message: unknown,
  error: unknown,
  watermark: bigint,
): ServerMessage | undefined {
  if (!message || typeof message !== "object") return undefined;
  const msg = message as Record<string, unknown>;
  const t = msg.type;
  const isAction = t === "action";
  let path: readonly [string, ...string[]];
  let ackClientSeq: number | undefined;
  if (t === "subscribe" || t === "updateParams" || t === "setLimit") {
    if (typeof msg.cutId !== "string") return;
    const id = msg.requestId ?? (msg.window as { requestId?: number } | undefined)?.requestId;
    path = [msg.cutId, t, String(msg.paramEpoch ?? ""), String(id ?? "")];
  } else {
    if ((!isAction && t !== "mutate" && t !== "mutateBatch") || typeof msg.clientSeq !== "number") return;
    ackClientSeq = msg.clientSeq;
    path = isAction
      ? [typeof msg.action === "string" && msg.action ? msg.action : "@unknown"]
      : t === "mutateBatch"
        ? ["@batch", ""]
        : [String(msg.table ?? ""), String(msg.key ?? "")];
  }
  return {
    type: "frame",
    frame: {
      cutId: isAction ? "@action" : ackClientSeq === undefined ? "@controlError" : "@ack",
      watermark,
      ...(typeof msg.clientId === "string" ? { clientId: msg.clientId } : {}),
      deltas: [
        {
          path,
          value: AsyncResult.fail(error, { waiting: false, previousSuccess: Option.none() }) as Entry<unknown>,
          weight: isAction ? 1 : -1,
          clock: clock(watermark, 0),
          ...(ackClientSeq !== undefined ? { ackClientSeq } : {}),
        },
      ],
    },
  };
}
