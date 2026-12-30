import type { ClientMessage, ControlContext, ControlMiddleware } from "../transport.js";
import { LatencyOverflowError, type LatencyController } from "./latency.js";

export interface DelayControlOptions {
  /** Derive lane key from the decoded control request context. Defaults to the default lane. */
  readonly lane?: string | ((ctx: ControlContext) => string | undefined);
  /**
   * Predicate returning `true` for control messages that may bypass delay.
   *
   * Security/ordering invariant: bypass ONLY applies to singleton requests
   * (`ctx.messages.length === 1`). Mixed batches combining a bypassable message
   * with other messages are rejected with HTTP 400.
   */
  readonly bypass?: (message: ClientMessage, ctx: ControlContext) => boolean;
}

const isAbortError = (err: unknown): boolean =>
  err instanceof Error && err.name === "AbortError";

/**
 * `ControlMiddleware` adapter scheduling decoded SSE control POST requests through a
 * `LatencyController`:
 * - Lane overflow -> HTTP 429 (`Retry-After: 1`)
 * - Global overflow or closed scheduler -> HTTP 503
 * - Client abort -> HTTP 499
 * - Mixed bypass + non-bypass batch -> HTTP 400
 */
export function delayControl(
  latency: LatencyController,
  options: DelayControlOptions = {},
): ControlMiddleware {
  return async (ctx, next) => {
    let bypass = false;
    if (options.bypass && ctx.messages.length > 0) {
      let bypassCount = 0;
      for (const msg of ctx.messages) {
        if (options.bypass(msg, ctx)) bypassCount += 1;
      }
      bypass = bypassCount > 0;
      if (bypass && ctx.messages.length > 1) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: "Bypass control message cannot be batched with other messages",
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      }
    }

    const lane =
      typeof options.lane === "function" ? options.lane(ctx) : options.lane;

    try {
      return await latency.schedule(() => next(), {
        ...(lane !== undefined ? { lane } : {}),
        signal: ctx.request.signal,
        bypass,
      });
    } catch (err) {
      if (err instanceof LatencyOverflowError) {
        if (err.reason === "lane") {
          return new Response(
            JSON.stringify({ ok: false, error: "Too many queued control requests" }),
            {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "1",
              },
            },
          );
        }
        return new Response(
          JSON.stringify({ ok: false, error: "Service unavailable" }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (ctx.request.signal?.aborted || isAbortError(err)) {
        return new Response(null, { status: 499 });
      }
      throw err;
    }
  };
}
