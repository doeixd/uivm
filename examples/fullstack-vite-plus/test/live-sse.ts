import { createSseTransport, type EventSourceLike } from "@doeixd/uivm/client";

// Drain finite control POSTs before transport.close() aborts them in Happy DOM.
// The EventSource receive stream stays open until close and must not be awaited.
export function openLiveSse(baseUrl: string) {
  const pending = new Set<Promise<Response>>();
  const sse = createSseTransport({
    url: `${baseUrl}/api/uivm/events`,
    controlUrl: `${baseUrl}/api/uivm/control`,
    eventSourceCtor: createHttpEventSourceCtor(baseUrl),
    async fetch(input, init) {
      const request = fetch(input, init);
      pending.add(request);
      try {
        return await request;
      } finally {
        pending.delete(request);
      }
    },
  });
  async function closeSse() {
    // More POSTs can start while earlier ones settle. The transport handles
    // fetch failures and cancels queued work synchronously on close.
    while (pending.size) await Promise.allSettled(pending);
    sse.close();
  }
  return { sse, closeSse };
}

function createHttpEventSourceCtor(baseUrl: string) {
  return class HttpEventSource implements EventSourceLike {
    readonly listeners = new Map<string, Set<(e: any) => void>>();
    readonly abort = new AbortController();
    readyState = 0;

    constructor(public readonly url: string) {
      void this.pump();
    }

    private async pump() {
      try {
        const fullUrl = this.url.startsWith("http") ? this.url : `${baseUrl}${this.url}`;
        const res = await fetch(fullUrl, { signal: this.abort.signal });
        this.readyState = 1;
        this.emit("open", {});
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const blocks = buf.split("\n\n");
          buf = blocks.pop() ?? "";
          for (const block of blocks) {
            let id: string | undefined;
            const dataLines: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("id: ")) id = line.slice(4);
              else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
            }
            if (dataLines.length > 0) {
              this.emit("message", { data: dataLines.join("\n"), lastEventId: id });
            }
          }
        }
      } catch {
        /* aborted or closed */
      }
    }

    emit(type: string, event: any) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
    }
    addEventListener(type: string, fn: (e: any) => void) {
      let set = this.listeners.get(type);
      if (!set) this.listeners.set(type, (set = new Set()));
      set.add(fn);
    }
    removeEventListener(type: string, fn: (e: any) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    close() {
      this.readyState = 2;
      this.abort.abort();
    }
  };
}
