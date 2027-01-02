/**
 * One instance per Pulse SSE connection. The transport has already serialized
 * each cut's requests. Independent reads in the same scheduling lane can
 * share one HTTP response (SSE reads only its status). Keep writes, actions
 * and disconnect cleanup separate, including across session resets.
 */
export function createPulseControlFetch(
  send: typeof fetch = fetch,
  covered?: (cutId: string, params: Record<string, readonly unknown[]>) => boolean,
): typeof fetch {
  type Batch = {
    key: string;
    bodies: string[];
    response: Promise<Response>;
    signal?: AbortSignal | null;
  };
  // Idle callbacks run on separate frames. Group them without delaying
  // foreground reads or priority promotions behind the idle window.
  const lanes: { immediate?: Batch; idle?: Batch; refresh?: Batch; cleanup?: Batch; background?: Batch } = {};
  return (url, init) => {
    const body = init?.body;
    if (typeof body !== "string" || init?.method !== "POST") return send(url, init);
    const { type, priority, clientId, view, cutId, params } = JSON.parse(body);
    // Only defer exact revalidation when a live batch already supplies this
    // editor. Cold reads, intent and promotions still go out this microtask.
    let lane: keyof typeof lanes = "immediate";
    if (type === "unsubscribe") lane = "cleanup";
    // Independent SSE frames can each park a cut in a different task. A POST
    // per downgrade exhausts HTTP/1.1 sockets and queues the next route chunk
    // behind the artificial delay. Keep foreground promotions immediate.
    else if (type === "setPriority" && (priority === "idle" || priority === "background")) lane = "background";
    else if (type === "subscribe") {
      if (priority === "idle") lane = "idle";
      else if (!priority && view === "issueDetail" && covered?.(cutId, params)) lane = "refresh";
    } else if (type !== "setPriority") return send(url, init);
    let pending = lanes[lane];
    const key = JSON.stringify([url, init.headers, init.credentials, clientId]);
    if (!pending || pending.key !== key || pending.signal?.aborted || pending.bodies.length >= 32) {
      const bodies: string[] = [];
      const windowMs = lane === "idle" ? 80 : lane === "refresh" ? 120 : lane === "background" ? 32 : 0;
      const ready = windowMs ? new Promise<void>(resolve => setTimeout(resolve, windowMs)) : Promise.resolve();
      const response = ready.then(() => {
        if (lanes[lane]?.bodies === bodies) delete lanes[lane];
        return send(url, { ...init, body: bodies.length === 1 ? body : "[" + bodies.join(",") + "]" });
      });
      // The SSE client aborts all in-flight reads together on reset/close.
      lanes[lane] = pending = { key, bodies, response, signal: init.signal };
    }
    pending.bodies.push(body);
    return pending.response;
  };
}
