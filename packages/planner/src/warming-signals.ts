import type { AdaptiveSnapshot } from "./adaptive-warming.js";

// Only an opted-in binding installs a listener. Keep the policy out of the client barrel.
export interface WarmObserver {
  view: string;
  hover(id: string): void;
  snapshot(): AdaptiveSnapshot;
}
export const observers = /* @__PURE__ */ new WeakMap<object, Set<WarmObserver>>();
export const payloads = /* @__PURE__ */ new WeakMap<object, number>();
let bindings = 0;
let encoder: TextEncoder | undefined;
export function observeWarm(client: object, observer: WarmObserver) {
  let group = observers.get(client);
  if (!group) observers.set(client, group = new Set());
  group.add(observer);
  bindings++;
  return () => {
    if (group.delete(observer)) bindings--;
    if (!group.size) observers.delete(client);
  };
}

// Count UTF-8 SSE data, excluding headers, framing and HTTP compression.
export function notePayload(frame: object, data: string) {
  if (bindings) payloads.set(frame, (encoder ??= new TextEncoder()).encode(data).length);
}
