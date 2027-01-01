/**
 * One instance per Pulse SSE connection. The transport has already serialized
 * each cut's requests. Independent reads queued in the same microtask can
 * share one HTTP response (SSE reads only its status). Keep writes, actions
 * and disconnect cleanup independent, including across session resets.
 */
export function createPulseControlFetch(send: typeof fetch = fetch): typeof fetch {
  type Batch = {
    key: string;
    bodies: string[];
    response: Promise<Response>;
    signal?: AbortSignal | null;
  };
  // Idle callbacks run on separate frames. Group them without delaying
  // foreground reads or priority promotions behind the idle window.
  const lanes: { immediate?: Batch; idle?: Batch } = {};
  return (url, init) => {
    const body = init?.body;
    if (typeof body !== "string" || init?.method !== "POST") return send(url, init);
    const { type, priority } = JSON.parse(body);
    if (type !== "subscribe" && type !== "setPriority") return send(url, init);

    const lane = type === "subscribe" && priority === "idle" ? "idle" : "immediate";
    let pending = lanes[lane];
    const key = JSON.stringify([url, init.headers, init.credentials]);
    if (!pending || pending.key !== key || pending.signal?.aborted || pending.bodies.length >= 32) {
      const bodies: string[] = [];
      const ready = lane === "idle" ? new Promise<void>(resolve => setTimeout(resolve, 80)) : Promise.resolve();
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
