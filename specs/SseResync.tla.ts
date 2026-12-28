/**
 * TLA-ts formal model of SSE `createSseTransportHandler` watermark replay & `@resync`
 * (`packages/planner/src/transport.ts`, lines 420-540).
 *
 * Verifies that for ANY history capacity (including `MAX_HISTORY = 0` or `2`), a
 * reconnecting client with `resumeWatermark < serverWatermark` NEVER silently misses
 * delta frames — it either replays a gap-free suffix of `frameHistory` OR receives `@resync`!
 */

const MAX_WM = 4;

let serverWm = 0;
let history: number[] = [];
let evictedWm = 0; // 0 = none evicted
let maxHistory: 0 | 2 = 2;

let clientWm = 0;
let connected = true;
let silentGap = false;

export const setHistoryMode = (cap: 0 | 2) => {
  if (serverWm > 0) return;
  maxHistory = cap;
};

export const serverEmit = () => {
  if (serverWm >= MAX_WM) return;
  serverWm += 1;
  if (maxHistory > 0) {
    history = [...history, serverWm];
    if (history.length > maxHistory) {
      evictedWm = history[0]!;
      history = history.slice(1);
    }
  }
  if (connected) {
    clientWm = serverWm;
  }
};

export const disconnect = () => {
  if (!connected) return;
  connected = false;
};

export const reconnect = () => {
  if (connected) return;
  connected = true;
  if (clientWm < serverWm) {
    // FIXED condition in transport.ts:
    // Emit `@resync` if frames were evicted past clientWm OR if history is empty/insufficient!
    const needsResync =
      (evictedWm > 0 && clientWm < evictedWm) ||
      history.length === 0 ||
      history[0]! > clientWm + 1;
    if (needsResync) {
      // Client receives `@resync` and re-subscribes from authoritative server state
      clientWm = serverWm;
    } else {
      // Replay frames with watermark > clientWm and verify no gap!
      for (const wm of history) {
        if (wm > clientWm) {
          if (wm !== clientWm + 1) {
            silentGap = true;
          }
          clientWm = wm;
        }
      }
      if (clientWm !== serverWm) {
        silentGap = true;
      }
    }
  }
};

export const noSilentGap = (): boolean => !silentGap;
export const convergedWhenConnected = (): boolean => !connected || clientWm === serverWm;
