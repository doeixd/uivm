/**
 * Cloudflare Pages Function proxying `/api/*` directly to the live
 * Cloudflare D1 + Durable Object Worker (`uivm-pulse-api.doeixd.workers.dev`)
 * so `https://uivm-pulse-demo.pages.dev` runs real HTTP SSE (`/api/uivm/events`),
 * real HTTP POSTs (`/api/uivm/control`), and real Cloudflare D1 persistence —
 * fully visible in Chrome DevTools' Network tab.
 */
const API_ORIGIN = "https://uivm-pulse-api.doeixd.workers.dev";

export const onRequest = async (context: { readonly request: Request }): Promise<Response> => {
  const incoming = context.request;
  const srcUrl = new URL(incoming.url);
  const targetUrl = new URL(srcUrl.pathname + srcUrl.search, API_ORIGIN);

  const headers = new Headers(incoming.headers);
  headers.delete("host");

  const init: RequestInit = {
    method: incoming.method,
    headers,
    redirect: "manual",
  };
  if (incoming.method !== "GET" && incoming.method !== "HEAD") {
    init.body = incoming.body;
  }

  const upstream = await fetch(targetUrl.toString(), init);
  const resHeaders = new Headers(upstream.headers);
  if (resHeaders.get("content-type")?.includes("text/event-stream")) {
    resHeaders.set("cache-control", "no-cache, no-transform");
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: resHeaders,
  });
};
