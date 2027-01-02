/** Keep only the forward tail of the filtered stepper, never a second list. */
export function createLookahead(now = Date.now) {
  let last: { scope: string; target: string; direction: number; time: number } | undefined;
  let tail: string[] = [];
  let interval = 0;
  return {
    reset() {
      last = undefined;
      tail = [];
    },
    step(scope: string, ids: readonly string[], index: number, direction: -1 | 1) {
      const target = ids[index + direction];
      if (!target || !ids[index]) return;
      const time = now();
      interval = last?.scope === scope && last.target === ids[index] && last.direction === direction
        ? time - last.time : 0;
      last = { scope, target, direction, time };
      tail = [];
      if (interval <= 0 || interval >= 2500) return;
      // The six adjacent leases already cover distances 1 through 3.
      for (let distance = 4; distance <= 16; distance++) {
        const id = ids[index + direction * (distance + 1)];
        if (!id) break;
        tail.push(id);
      }
    },
    predict(scope: string, active: string, coldMs: number) {
      if (!last || last.scope !== scope || last.target !== active || now() - last.time >= 2500 || !tail.length) return [];
      return tail.slice(0, Math.max(0, Math.ceil(coldMs / interval) - 1));
    },
  };
}
