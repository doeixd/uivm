import { afterEach, expect, it, vi } from "vitest";
import { createAdaptiveSweep } from "../src/adaptive-warming.js";
import type { ClientDevEvent, IvmClient } from "../src/client.js";
import { observers } from "../src/warming-signals.js";

afterEach(() => vi.useRealTimers());

function simulator(mode: "observe" | "auto") {
  const hints = { constrained: false, paused: false };
  let listener!: (event: ClientDevEvent) => void;
  const client = {
    subscribeEvents(fn: typeof listener) { listener = fn; return () => {}; },
  } as unknown as IvmClient;
  const emit = (type: string, cutId: string, extra = {}) => listener({ type, cutId, view: "detail", ...extra } as ClientDevEvent);
  const keys = Array.from({ length: 8 }, (_, i) => "issue-" + i);
  const mounts = new Map();
  const policy = createAdaptiveSweep(client, mounts, "detail", "project", "id", {
    maxRows: 64, maxScopes: 1, batchSize: 8, targetBatchBytes: 800,
    maxBytes: 2400, settleMs: 1, ttlMs: 10_000,
  }, mode, () => hints);
  function batch(cut: string, distance: number, used: number) {
    const finish = policy.reserve("p", keys, keys.map(() => distance));
    mounts.set(cut, { foreground: () => false, params: () => ({ project: ["p"], id: keys }) });
    emit("cut:frame", cut, { payloadBytes: 800 });
    finish(true, 9999);
    for (const key of keys.slice(0, used)) {
      mounts.set(key, { params: () => ({ id: [key] }) });
      observers.get(client)?.forEach(o => o.hover(key));
      emit("cut:mount", key, { batchSource: cut });
    }
    emit("cut:dispose", cut);
  }
  return { policy, hints, emit, batch, client, mounts };
}

it.each(["auto", "observe"] as const)("learns from eviction without changing the observation baseline (%s)", mode => {
  vi.useFakeTimers();
  const { policy, hints, batch, emit, client } = simulator(mode);
  expect(policy.begin()).toBe(64);
  batch("A", 5, 0);
  expect(policy.snapshot()).toMatchObject({ payloadBytes: 800, reserved: 0, spent: 800 });
  expect(policy.capacity()).toBe(16);
  vi.advanceTimersByTime(5001);
  expect(policy.begin()).toBe(mode === "auto" ? 32 : 64);
  expect(policy.snapshot().proposed).toBe(32);
  batch("B", 30, 8);
  expect(policy.farFirst()).toBe(mode === "auto");
  expect(policy.snapshot()).toMatchObject({ hovers: 8, conversions: 8, hits: 8 });
  hints.constrained = true;
  expect(policy.begin()).toBe(mode === "auto" ? 8 : 64);
  hints.paused = true;
  expect(policy.paused()).toBe(mode === "auto");
  const settle = policy.reserve("p", ["late"], [1]);
  emit("session:reset", "");
  settle(true, 5000);
  expect(policy.snapshot()).toMatchObject({ hits: 0, proposed: 64, payloadBytes: 0, spent: 0, reserved: 0 });
  policy.dispose();
  expect(observers.has(client)).toBe(false);
});

it("keeps in-flight reservations separate and counts cold latency once", () => {
  vi.useFakeTimers();
  const { policy, mounts, emit } = simulator("auto");
  policy.begin();
  mounts.set("cold", { foreground: () => true, detailHydrated: () => false, params: () => ({ id: ["one"] }) });
  emit("cut:mount", "cold");
  vi.advanceTimersByTime(2000);
  emit("cut:frame", "cold");
  vi.advanceTimersByTime(1000);
  emit("cut:frame", "cold");
  expect(policy.snapshot().coldMs).toBe(2000);
  const finish = policy.reserve("p", ["one", "two"], [4, 5]);
  expect(policy.capacity()).toBe(22);
  finish(false, 300);
  finish(false, 300);
  expect(policy.snapshot()).toMatchObject({ reserved: 0, spent: 300, failures: 1 });
  expect(policy.capacity()).toBe(21);
  policy.dispose();
});
