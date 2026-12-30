import { describe, expect, it, vi } from "vitest";
import {
  createManagedSkeletonTimer,
  createTransitionCoordinator,
  resolveTransitionPolicy,
  resolveWaitForKeys,
  type TransitionClock,
  type TransitionSnapshot,
} from "../src/transition-coordinator.js";

// ---------------------------------------------------------------------------
// Deterministic Fake Clock
// ---------------------------------------------------------------------------

interface ScheduledTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly seq: number;
  readonly fn: () => void;
  cancelled: boolean;
}

class FakeTransitionClock implements TransitionClock {
  private currentMs = 0;
  private nextId = 1;
  private nextSeq = 1;
  private timers = new Map<number, ScheduledTimer>();
  public totalScheduled = 0;

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    const delay = Math.max(0, ms);
    const timer: ScheduledTimer = {
      id,
      dueAt: this.currentMs + delay,
      seq: this.nextSeq++,
      fn,
      cancelled: false,
    };
    this.timers.set(id, timer);
    this.totalScheduled += 1;
    return id;
  }

  clearTimeout(id: unknown): void {
    const timer = this.timers.get(id as number);
    if (timer) {
      timer.cancelled = true;
      this.timers.delete(id as number);
    }
  }

  activeTimerCount(): number {
    return this.timers.size;
  }

  /** Jump clock without firing intermediate timers (simulates delayed event loop). */
  jumpWithoutFiring(targetMs: number): void {
    if (targetMs < this.currentMs) {
      throw new Error(`Cannot move clock backwards from ${this.currentMs} to ${targetMs}`);
    }
    this.currentMs = targetMs;
  }

  /** Advance clock to `targetMs`, executing due timers in deterministic `(dueAt, seq)` order. */
  advanceTo(targetMs: number): void {
    if (targetMs < this.currentMs) {
      throw new Error(`Cannot move clock backwards from ${this.currentMs} to ${targetMs}`);
    }
    while (true) {
      let next: ScheduledTimer | undefined;
      for (const timer of this.timers.values()) {
        if (timer.cancelled || timer.dueAt > targetMs) continue;
        if (
          !next ||
          timer.dueAt < next.dueAt ||
          (timer.dueAt === next.dueAt && timer.seq < next.seq)
        ) {
          next = timer;
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      if (next.dueAt > this.currentMs) {
        this.currentMs = next.dueAt;
      }
      if (!next.cancelled) {
        next.fn();
      }
    }
    this.currentMs = targetMs;
  }

  advanceBy(deltaMs: number): void {
    this.advanceTo(this.currentMs + deltaMs);
  }
}

// ---------------------------------------------------------------------------
// Acceptance Tests (RFC #4 Follow-up 1 §§2–6)
// ---------------------------------------------------------------------------

describe("Transition Timing & Readiness Coordinator", () => {
  it("1. warm hit at 0 ms commits immediately with 0 indicator, 0 skeleton, 0 timers, and 0 leases", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });

    const acquireLease = vi.fn();
    const releaseLease = vi.fn();
    const commitContent = vi.fn();
    const revealFallback = vi.fn();
    const disposeAttempt = vi.fn();

    const attempt = coordinator.startAttempt({
      from: "/projects",
      to: "/projects/p1/issues/42",
      hasPreviousScreen: true,
      policy: {
        holdMs: 150,
        indicatorDelayMs: 50,
        minimumIndicatorMs: 100,
      },
      policySource: "outlet",
      requiredKeys: [],
      cacheAdopted: true,
      onAcquireForegroundLease: acquireLease,
      onCommitContent: commitContent,
      onRevealFallback: revealFallback,
      onReleaseForegroundLease: releaseLease,
      onDisposeAttempt: disposeAttempt,
    });

    expect(attempt.navigationId).toBe(1);
    expect(commitContent).toHaveBeenCalledTimes(1);
    expect(revealFallback).not.toHaveBeenCalled();
    expect(acquireLease).not.toHaveBeenCalled();
    expect(releaseLease).not.toHaveBeenCalled();
    expect(disposeAttempt).not.toHaveBeenCalled();
    expect(clock.totalScheduled).toBe(0);
    expect(clock.activeTimerCount()).toBe(0);

    const snap = coordinator.snapshot();
    expect(snap.phase).toBe("committed");
    expect(snap.indicatorVisible).toBe(false);
    expect(snap.holdRemainingMs).toBe(0);
    expect(snap.committedAt).toBe(0);
    expect(snap.shellRevealedAt).toBeUndefined();
    expect(snap.pendingRequired).toEqual([]);

    const history = coordinator.getHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.warmHit).toBe(true);
    expect(history[0]?.cacheAdopted).toBe(true);
    expect(history[0]?.timeToUsableMs).toBe(0);
    expect(history[0]?.indicatorShown).toBe(false);
    expect(history[0]?.fallbackRevealed).toBe(false);

    // Explicit empty `waitFor: []` also commits immediately at 0 ms without waiting for data.
    const commitEmptyWait = vi.fn();
    coordinator.startAttempt({
      from: "/projects/p1/issues/42",
      to: "/settings",
      hasPreviousScreen: true,
      policy: { holdMs: 150, indicatorDelayMs: 50, waitFor: [] },
      requiredKeys: ["profile"],
      onCommitContent: commitEmptyWait,
    });
    expect(commitEmptyWait).toHaveBeenCalledTimes(1);
    expect(clock.totalScheduled).toBe(0);
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().pendingRequired).toEqual([]);
    expect(coordinator.snapshot().pendingDeferred).toEqual(["profile"]);

    coordinator.dispose();
  });

  it("2. ready at 35 ms (< indicatorDelayMs 50 ms) swaps immediately with no indicator ever shown", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });

    const seenIndicatorValues: boolean[] = [];
    const unsubscribe = coordinator.snapshot.subscribe((s) => {
      seenIndicatorValues.push(s.indicatorVisible);
    });

    const acquireLease = vi.fn();
    const releaseLease = vi.fn();
    const commitContent = vi.fn();
    const revealFallback = vi.fn();

    const attempt = coordinator.startAttempt({
      from: "/issues",
      to: "/issues/42",
      hasPreviousScreen: true,
      policy: {
        holdMs: 150,
        indicatorDelayMs: 50,
        minimumIndicatorMs: 100,
      },
      requiredKeys: ["issue"],
      onAcquireForegroundLease: acquireLease,
      onCommitContent: commitContent,
      onRevealFallback: revealFallback,
      onReleaseForegroundLease: releaseLease,
    });

    expect(acquireLease).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().phase).toBe("holding");
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(coordinator.snapshot().holdRemainingMs).toBe(150);

    clock.advanceTo(35);
    expect(coordinator.snapshot().holdRemainingMs).toBe(115);
    attempt.markReady("issue");

    expect(commitContent).toHaveBeenCalledTimes(1);
    expect(revealFallback).not.toHaveBeenCalled();
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledWith(attempt.navigationId, "committed");
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().committedAt).toBe(35);
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(clock.activeTimerCount()).toBe(0);

    // Advance past 50 ms and 150 ms — indicator & fallback timers were cancelled!
    clock.advanceTo(200);
    expect(seenIndicatorValues.every((v) => v === false)).toBe(true);
    expect(revealFallback).not.toHaveBeenCalled();
    expect(commitContent).toHaveBeenCalledTimes(1);

    unsubscribe();
    coordinator.dispose();
  });

  it("3. ready at 90 ms (indicatorDelayMs: 50, minimumIndicatorMs: 100): bar at 50 ms, swap & lease release at 90 ms, bar finishes at 150 ms", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });

    const events: string[] = [];
    const attempt = coordinator.startAttempt({
      from: "/issues",
      to: "/issues/42",
      hasPreviousScreen: true,
      policy: {
        holdMs: 150,
        indicatorDelayMs: 50,
        minimumIndicatorMs: 100,
      },
      requiredKeys: ["issue"],
      onAcquireForegroundLease: () => events.push(`acquire@${clock.now()}`),
      onCommitContent: () => events.push(`commit@${clock.now()}`),
      onRevealFallback: () => events.push(`fallback@${clock.now()}`),
      onReleaseForegroundLease: (_id, reason) =>
        events.push(`release:${reason}@${clock.now()}`),
    });

    // At 49 ms: still holding, indicator NOT yet visible
    clock.advanceTo(49);
    expect(coordinator.snapshot().phase).toBe("holding");
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(coordinator.snapshot().holdRemainingMs).toBe(101);

    // At 50 ms: indicator appears!
    clock.advanceTo(50);
    expect(coordinator.snapshot().phase).toBe("holding");
    expect(coordinator.snapshot().indicatorVisible).toBe(true);
    expect(coordinator.snapshot().holdRemainingMs).toBe(100);

    // At 90 ms: content ready -> swaps AND releases foreground lease immediately!
    clock.advanceTo(90);
    attempt.markReady("issue");

    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().committedAt).toBe(90);
    expect(coordinator.snapshot().holdRemainingMs).toBe(0);
    // Decorative indicator stays visible until 50 + 100 = 150 ms without blocking swap or lease!
    expect(coordinator.snapshot().indicatorVisible).toBe(true);
    expect(events).toEqual([
      "acquire@0",
      "commit@90",
      "release:committed@90",
    ]);

    // At 149 ms: bar still visible
    clock.advanceTo(149);
    expect(coordinator.snapshot().indicatorVisible).toBe(true);

    // At 150 ms: decorative bar hides cleanly, 0 timers remain
    clock.advanceTo(150);
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(clock.activeTimerCount()).toBe(0);
    expect(events).toEqual([
      "acquire@0",
      "commit@90",
      "release:committed@90",
    ]);

    const record = coordinator.getHistory()[0];
    expect(record?.indicatorShownAt).toBe(50);
    expect(record?.indicatorHiddenAt).toBe(150);
    expect(record?.committedAt).toBe(90);
    expect(record?.foregroundLeaseReleasedAt).toBe(90);

    coordinator.dispose();
  });

  it("4. exact tie at 150 ms: readiness recheck wins over fallback in both callback orders, while 151 ms reveals fallback at 150 ms", () => {
    // Order A: readiness callback executes BEFORE deadline timer at 150 ms
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const commit = vi.fn();
      const fallback = vi.fn();

      // Queue readiness callback BEFORE startAttempt schedules deadline timer at 150 ms
      let attemptRef: ReturnType<typeof coordinator.startAttempt> | undefined;
      clock.setTimeout(() => attemptRef?.markReady("issue"), 150);

      attemptRef = coordinator.startAttempt({
        from: "/issues",
        to: "/issues/42",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["issue"],
        onCommitContent: commit,
        onRevealFallback: fallback,
      });

      clock.advanceTo(149);
      expect(coordinator.snapshot().phase).toBe("holding");
      expect(coordinator.snapshot().holdRemainingMs).toBe(1);

      clock.advanceTo(150);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(coordinator.snapshot().phase).toBe("committed");
      expect(coordinator.snapshot().committedAt).toBe(150);
      expect(clock.activeTimerCount()).toBe(0);
      coordinator.dispose();
    }

    // Order B: deadline timer fires FIRST at 150 ms, readiness timer fires SECOND at 150 ms
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const commit = vi.fn();
      const fallback = vi.fn();

      const attempt = coordinator.startAttempt({
        from: "/issues",
        to: "/issues/42",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["issue"],
        onCommitContent: commit,
        onRevealFallback: fallback,
      });

      // Scheduled AFTER deadline timer, also due at exactly 150 ms!
      clock.setTimeout(() => attempt.markReady("issue"), 150);

      clock.advanceTo(149);
      expect(coordinator.snapshot().phase).toBe("holding");

      clock.advanceTo(150);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(coordinator.snapshot().phase).toBe("committed");
      expect(coordinator.snapshot().committedAt).toBe(150);
      expect(clock.activeTimerCount()).toBe(0);
      coordinator.dispose();
    }

    // Order C: synchronous `isReady` probe already true when deadline wakes up (including delayed event loop)
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const commit = vi.fn();
      const fallback = vi.fn();
      let readyFlag = false;

      coordinator.startAttempt({
        from: "/issues",
        to: "/issues/42",
        hasPreviousScreen: true,
        policy: { holdMs: 150 },
        requiredKeys: ["issue"],
        isReady: () => readyFlag,
        onCommitContent: commit,
        onRevealFallback: fallback,
      });

      // Simulate delayed event loop waking at 165 ms when data is already ready
      readyFlag = true;
      clock.jumpWithoutFiring(165);
      clock.advanceTo(165);

      expect(commit).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(coordinator.snapshot().phase).toBe("committed");
      expect(clock.activeTimerCount()).toBe(0);
      coordinator.dispose();
    }

    // Contrast: data ready at 151 ms -> fallback revealed at 150 ms, then commit at 151 ms
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const events: string[] = [];

      const attempt = coordinator.startAttempt({
        from: "/issues",
        to: "/issues/42",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["issue"],
        onRevealFallback: () => events.push(`fallback@${clock.now()}`),
        onCommitContent: () => events.push(`commit@${clock.now()}`),
      });

      clock.advanceTo(149);
      expect(coordinator.snapshot().phase).toBe("holding");
      expect(coordinator.snapshot().holdRemainingMs).toBe(1);

      clock.advanceTo(150);
      expect(coordinator.snapshot().phase).toBe("fallback");
      expect(coordinator.snapshot().shellRevealedAt).toBe(150);

      clock.advanceTo(151);
      attempt.markReady("issue");
      expect(coordinator.snapshot().phase).toBe("committed");
      expect(coordinator.snapshot().committedAt).toBe(151);
      expect(events).toEqual(["fallback@150", "commit@151"]);
      expect(clock.activeTimerCount()).toBe(0);
      coordinator.dispose();
    }
  });

  it("5. code ready at 110 ms, data at 240 ms -> 40 ms remaining hold, shell at 150 ms, foreground lease held until 240 ms", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });

    const events: string[] = [];
    const fallbackKinds: Array<{ kind: string; codeReady: boolean }> = [];

    const attempt = coordinator.startAttempt({
      from: "/issues",
      to: "/issues/42",
      hasPreviousScreen: true,
      codePending: true,
      policy: { holdMs: 150, indicatorDelayMs: 50 },
      requiredKeys: ["issue"],
      onAcquireForegroundLease: () => events.push(`acquire@${clock.now()}`),
      onRevealFallback: (_snap, info) => {
        events.push(`fallback:${info.kind}@${clock.now()}`);
        fallbackKinds.push(info);
      },
      onCommitContent: () => events.push(`commit@${clock.now()}`),
      onReleaseForegroundLease: (_id, reason) =>
        events.push(`release:${reason}@${clock.now()}`),
    });

    clock.advanceTo(50);
    expect(coordinator.snapshot().indicatorVisible).toBe(true);

    // Code finishes at 110 ms -> 40 ms hold budget remains (never restarts!)
    clock.advanceTo(110);
    attempt.markCodeReady();
    expect(attempt.remainingHoldMs()).toBe(40);
    expect(coordinator.snapshot().phase).toBe("holding");
    expect(coordinator.snapshot().holdRemainingMs).toBe(40);

    clock.advanceTo(149);
    expect(coordinator.snapshot().phase).toBe("holding");
    expect(coordinator.snapshot().holdRemainingMs).toBe(1);

    // Deadline at 150 ms -> reveal destination shell (codeReady: true), keep foreground lease!
    clock.advanceTo(150);
    expect(coordinator.snapshot().phase).toBe("fallback");
    expect(coordinator.snapshot().shellRevealedAt).toBe(150);
    expect(coordinator.snapshot().indicatorVisible).toBe(true);
    expect(fallbackKinds).toEqual([{ kind: "data", codeReady: true }]);
    expect(events).toEqual(["acquire@0", "fallback:data@150"]);

    // Data settles at 240 ms -> commit & release foreground lease!
    clock.advanceTo(240);
    attempt.markReady("issue");
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().committedAt).toBe(240);
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(events).toEqual([
      "acquire@0",
      "fallback:data@150",
      "commit@240",
      "release:committed@240",
    ]);
    expect(clock.activeTimerCount()).toBe(0);

    coordinator.dispose();
  });

  it("6. code ready at 220 ms, data at 300 ms -> eager fallback at 150 ms, shell at 220 ms, real data at 300 ms, no second hold", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });

    const events: string[] = [];
    const attempt = coordinator.startAttempt({
      from: "/issues",
      to: "/issues/42",
      hasPreviousScreen: true,
      codePending: true,
      policy: { holdMs: 150, indicatorDelayMs: 50 },
      requiredKeys: ["issue"],
      onAcquireForegroundLease: () => events.push(`acquire@${clock.now()}`),
      onRevealFallback: (_snap, info) =>
        events.push(`fallback:${info.kind}@${clock.now()}`),
      onCodeReadyInFallback: () => events.push(`shell@${clock.now()}`),
      onCommitContent: () => events.push(`commit@${clock.now()}`),
      onReleaseForegroundLease: () => events.push(`release@${clock.now()}`),
    });

    clock.advanceTo(150);
    expect(coordinator.snapshot().phase).toBe("fallback");
    expect(coordinator.snapshot().shellRevealedAt).toBe(150);
    expect(events).toEqual(["acquire@0", "fallback:code@150"]);

    // Code resolves at 220 ms -> mount destination shell immediately with NO second hold!
    clock.advanceTo(220);
    attempt.markCodeReady();
    expect(coordinator.snapshot().phase).toBe("fallback");
    expect(coordinator.snapshot().holdRemainingMs).toBe(0);
    expect(clock.activeTimerCount()).toBe(0);
    expect(events).toEqual(["acquire@0", "fallback:code@150", "shell@220"]);

    // Data resolves at 300 ms -> commit & release lease!
    clock.advanceTo(300);
    attempt.markReady("issue");
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().committedAt).toBe(300);
    expect(events).toEqual([
      "acquire@0",
      "fallback:code@150",
      "shell@220",
      "commit@300",
      "release@300",
    ]);
    expect(clock.activeTimerCount()).toBe(0);

    coordinator.dispose();
  });

  it("7. deferred keys (comments at 900 ms) do NOT block route commit at 60 ms or prolong route indicator", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });

    const commit = vi.fn();
    const releaseLease = vi.fn();

    const attempt = coordinator.startAttempt({
      from: "/issues",
      to: "/issues/42",
      hasPreviousScreen: true,
      policy: {
        holdMs: 150,
        indicatorDelayMs: 50,
        minimumIndicatorMs: 0,
        waitFor: [{ name: "issue" }],
      },
      requiredKeys: ["issue", "commentCounts"],
      deferredKeys: ["comments"],
      onCommitContent: commit,
      onReleaseForegroundLease: releaseLease,
    });

    expect(coordinator.snapshot().pendingRequired).toEqual(["issue"]);
    expect(coordinator.snapshot().pendingDeferred).toEqual([
      "comments",
      "commentCounts",
    ]);

    clock.advanceTo(50);
    expect(coordinator.snapshot().indicatorVisible).toBe(true);

    // Issue ready at 60 ms -> route commits immediately & indicator hides immediately!
    clock.advanceTo(60);
    attempt.markReady("issue");

    expect(commit).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().committedAt).toBe(60);
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(coordinator.snapshot().pendingRequired).toEqual([]);
    expect(coordinator.snapshot().pendingDeferred).toEqual([
      "comments",
      "commentCounts",
    ]);
    expect(clock.activeTimerCount()).toBe(0);

    // Deferred keys resolve much later at 900 ms without reopening transition or indicator
    clock.advanceTo(900);
    attempt.markDeferredReady("comments");
    attempt.markDeferredReady("commentCounts");

    expect(commit).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().phase).toBe("committed");
    expect(coordinator.snapshot().indicatorVisible).toBe(false);
    expect(coordinator.snapshot().pendingDeferred).toEqual([]);

    // Also validate `resolveWaitForKeys` rejects unknown references per RFC §3
    expect(
      resolveWaitForKeys([{ name: "issue" }], ["issue", "comments"]),
    ).toEqual(["issue"]);
    expect(resolveWaitForKeys(undefined, ["issue", "comments"])).toEqual([
      "issue",
      "comments",
    ]);
    expect(resolveWaitForKeys([], ["issue", "comments"])).toEqual([]);
    expect(() =>
      resolveWaitForKeys(["unknownView"], ["issue", "comments"]),
    ).toThrow(/Unknown transition\.waitFor reference\(s\): unknownView/);

    coordinator.dispose();
  });

  it("8. guard still pending at 150 ms NEVER reveals protected destination until guard authorizes (and denial aborts immediately)", () => {
    // 8a. Guard authorizes after deadline while data still pending -> reveals fallback immediately
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const commit = vi.fn();
      const fallback = vi.fn();
      const releaseLease = vi.fn();

      const attempt = coordinator.startAttempt({
        from: "/public",
        to: "/admin",
        hasPreviousScreen: true,
        guardPending: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["adminData"],
        onCommitContent: commit,
        onRevealFallback: fallback,
        onReleaseForegroundLease: releaseLease,
      });

      // Pending indicator IS allowed while guard runs
      clock.advanceTo(50);
      expect(coordinator.snapshot().indicatorVisible).toBe(true);

      // Deadline at 150 ms MUST NOT reveal protected destination or bypass guard!
      clock.advanceTo(150);
      expect(fallback).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(coordinator.snapshot().phase).toBe("holding");
      expect(coordinator.snapshot().holdRemainingMs).toBe(0);

      // Guard authorizes at 200 ms -> immediately reveals fallback (no restarted hold!)
      clock.advanceTo(200);
      attempt.markGuardComplete(true);
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("fallback");
      expect(coordinator.snapshot().shellRevealedAt).toBe(200);
      expect(releaseLease).not.toHaveBeenCalled();

      // Data arrives at 260 ms -> commits & releases lease
      clock.advanceTo(260);
      attempt.markReady("adminData");
      expect(commit).toHaveBeenCalledTimes(1);
      expect(releaseLease).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("committed");
      coordinator.dispose();
    }

    // 8b. Data finishes before guard authorizes -> still waits for guard, then commits directly
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const commit = vi.fn();
      const fallback = vi.fn();

      const attempt = coordinator.startAttempt({
        from: "/public",
        to: "/admin",
        hasPreviousScreen: true,
        guardPending: true,
        policy: { holdMs: 150 },
        requiredKeys: ["adminData"],
        onCommitContent: commit,
        onRevealFallback: fallback,
      });

      clock.advanceTo(180);
      attempt.markReady("adminData");
      expect(commit).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();

      clock.advanceTo(200);
      attempt.markGuardComplete(true);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(coordinator.snapshot().phase).toBe("committed");
      coordinator.dispose();
    }

    // 8c. Guard denies -> aborts immediately, hides indicator, releases lease, disposes once
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const commit = vi.fn();
      const fallback = vi.fn();
      const denied = vi.fn();
      const releaseLease = vi.fn();
      const disposeAttempt = vi.fn();

      const attempt = coordinator.startAttempt({
        from: "/public",
        to: "/admin",
        hasPreviousScreen: true,
        guardPending: true,
        policy: { holdMs: 150, indicatorDelayMs: 50, minimumIndicatorMs: 100 },
        requiredKeys: ["adminData"],
        onCommitContent: commit,
        onRevealFallback: fallback,
        onGuardDenied: denied,
        onReleaseForegroundLease: releaseLease,
        onDisposeAttempt: disposeAttempt,
      });

      clock.advanceTo(60);
      expect(coordinator.snapshot().indicatorVisible).toBe(true);

      attempt.markGuardComplete(false);
      expect(denied).toHaveBeenCalledTimes(1);
      expect(commit).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      expect(releaseLease).toHaveBeenCalledTimes(1);
      expect(disposeAttempt).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("idle");
      expect(coordinator.snapshot().indicatorVisible).toBe(false);
      expect(clock.activeTimerCount()).toBe(0);
      expect(attempt.isStale()).toBe(true);

      coordinator.dispose();
    }
  });

  it("9. supersession A -> B -> C (holding & post-shell): 0 stale commits, 0 leaked timers/leases, B disposed once, indicator continuity", () => {
    // 9a. B superseded while still holding A (never committed or revealed shell)
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });

      const activeLeases = new Set<number>();
      const bCommit = vi.fn();
      const bFallback = vi.fn();
      let bDisposeCount = 0;
      let reentrantReadySawStale = false;

      const attemptB = coordinator.startAttempt({
        from: "/a",
        to: "/b",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50, minimumIndicatorMs: 100 },
        requiredKeys: ["bData"],
        onAcquireForegroundLease: (id) => activeLeases.add(id),
        onCommitContent: bCommit,
        onRevealFallback: bFallback,
        onReleaseForegroundLease: (id) => activeLeases.delete(id),
        onDisposeAttempt: () => {
          bDisposeCount += 1;
          // Attempt B MUST already be synchronously stale inside cleanup!
          reentrantReadySawStale = attemptB.isStale();
          attemptB.markReady("bData");
        },
      });

      // Advance to 60 ms so indicator is visible
      clock.advanceTo(60);
      expect(coordinator.snapshot().indicatorVisible).toBe(true);

      const cCommit = vi.fn();
      const cFallback = vi.fn();
      const cDispose = vi.fn();

      // Supersede B with C at 80 ms (even if naive router passes from: "/b", retains "/a"!)
      clock.advanceTo(80);
      const attemptC = coordinator.startAttempt({
        from: "/b",
        to: "/c",
        hasPreviousScreen: true,
        supersessionReason: "user-clicked-c",
        policy: { holdMs: 150, indicatorDelayMs: 50, minimumIndicatorMs: 100 },
        requiredKeys: ["cData"],
        onAcquireForegroundLease: (id) => activeLeases.add(id),
        onCommitContent: cCommit,
        onRevealFallback: cFallback,
        onReleaseForegroundLease: (id) => activeLeases.delete(id),
        onDisposeAttempt: cDispose,
      });

      expect(attemptB.isStale()).toBe(true);
      expect(reentrantReadySawStale).toBe(true);
      expect(bDisposeCount).toBe(1);
      expect(bCommit).not.toHaveBeenCalled();
      expect(bFallback).not.toHaveBeenCalled();

      // Retains A as displayed screen and keeps already-visible indicator without restarting!
      expect(coordinator.snapshot().from).toBe("/a");
      expect(coordinator.snapshot().to).toBe("/c");
      expect(coordinator.snapshot().indicatorVisible).toBe(true);
      expect(activeLeases.size).toBe(1);
      expect(activeLeases.has(attemptC.navigationId)).toBe(true);

      // Late callbacks on B are completely ignored
      attemptB.markReady("bData");
      attemptB.markCodeReady();
      attemptB.markError(new Error("late B error"));
      attemptB.markCancelled("late cancel");
      expect(bCommit).not.toHaveBeenCalled();
      expect(bDisposeCount).toBe(1);

      // C commits at 120 ms (within C's own fresh 80+150=230 ms budget)
      clock.advanceTo(120);
      attemptC.markReady("cData");
      expect(cCommit).toHaveBeenCalledTimes(1);
      expect(cFallback).not.toHaveBeenCalled();
      expect(activeLeases.size).toBe(0);
      expect(cDispose).not.toHaveBeenCalled();

      // Indicator started at t=50 with min 100 -> finishes cleanly at t=150 (no restart!)
      expect(coordinator.snapshot().indicatorVisible).toBe(true);
      clock.advanceTo(150);
      expect(coordinator.snapshot().indicatorVisible).toBe(false);
      expect(clock.activeTimerCount()).toBe(0);

      const history = coordinator.getHistory();
      expect(history[0]?.outcome).toBe("superseded");
      expect(history[0]?.supersessionReason).toBe("user-clicked-c");
      expect(history[1]?.outcome).toBe("committed");

      coordinator.dispose();
    }

    // 9b. B already revealed shell at 150 ms, then superseded by C at 180 ms -> C transitions from B!
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });

      const activeLeases = new Set<number>();
      const bCommit = vi.fn();
      const bFallback = vi.fn();
      const bDispose = vi.fn();

      const attemptB = coordinator.startAttempt({
        from: "/a",
        to: "/b",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["bData"],
        onAcquireForegroundLease: (id) => activeLeases.add(id),
        onCommitContent: bCommit,
        onRevealFallback: bFallback,
        onReleaseForegroundLease: (id) => activeLeases.delete(id),
        onDisposeAttempt: bDispose,
      });

      clock.advanceTo(150);
      expect(bFallback).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("fallback");
      expect(activeLeases.has(attemptB.navigationId)).toBe(true);

      const cCommit = vi.fn();
      clock.advanceTo(180);
      const attemptC = coordinator.startAttempt({
        to: "/c",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["cData"],
        onAcquireForegroundLease: (id) => activeLeases.add(id),
        onCommitContent: cCommit,
        onReleaseForegroundLease: (id) => activeLeases.delete(id),
      });

      // Because B already revealed its shell, C transitions from "/b"!
      expect(coordinator.snapshot().from).toBe("/b");
      expect(coordinator.snapshot().to).toBe("/c");
      expect(bDispose).toHaveBeenCalledTimes(1);
      expect(activeLeases.size).toBe(1);
      expect(activeLeases.has(attemptC.navigationId)).toBe(true);

      // Stale B readiness at 190 ms does nothing
      clock.advanceTo(190);
      attemptB.markReady("bData");
      expect(bCommit).not.toHaveBeenCalled();

      // C completes at 200 ms
      clock.advanceTo(200);
      attemptC.markReady("cData");
      expect(cCommit).toHaveBeenCalledTimes(1);
      expect(activeLeases.size).toBe(0);
      expect(clock.activeTimerCount()).toBe(0);

      coordinator.dispose();
    }
  });

  it("10. first visit (hasPreviousScreen: false) and SSR (isSsr: true) skip the 150 ms blank hold", () => {
    // First visit
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const fallback = vi.fn();
      const commit = vi.fn();
      const acquireLease = vi.fn();
      const releaseLease = vi.fn();

      const attempt = coordinator.startAttempt({
        to: "/issues",
        hasPreviousScreen: false,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["issues"],
        onAcquireForegroundLease: acquireLease,
        onRevealFallback: fallback,
        onCommitContent: commit,
        onReleaseForegroundLease: releaseLease,
      });

      expect(fallback).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("fallback");
      expect(coordinator.snapshot().shellRevealedAt).toBe(0);
      expect(coordinator.snapshot().holdRemainingMs).toBe(0);
      expect(acquireLease).toHaveBeenCalledTimes(1);
      expect(releaseLease).not.toHaveBeenCalled();

      clock.advanceTo(80);
      attempt.markReady("issues");
      expect(commit).toHaveBeenCalledTimes(1);
      expect(releaseLease).toHaveBeenCalledTimes(1);
      expect(clock.activeTimerCount()).toBe(0);
      coordinator.dispose();
    }

    // SSR
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const fallback = vi.fn();
      const commit = vi.fn();

      const attempt = coordinator.startAttempt({
        from: "/a",
        to: "/b",
        hasPreviousScreen: true,
        isSsr: true,
        policy: { holdMs: 150, indicatorDelayMs: 50, minimumIndicatorMs: 100 },
        requiredKeys: ["b"],
        onRevealFallback: fallback,
        onCommitContent: commit,
      });

      expect(fallback).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("fallback");
      expect(coordinator.snapshot().indicatorVisible).toBe(false);
      // Zero client timers scheduled during SSR!
      expect(clock.totalScheduled).toBe(0);
      expect(clock.activeTimerCount()).toBe(0);

      attempt.markReady("b");
      expect(commit).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().phase).toBe("committed");
      expect(clock.totalScheduled).toBe(0);
      coordinator.dispose();
    }
  });

  it("11. policy resolution preserves explicit 0, clamps invalid durations, emits dev conflict warnings, and dispose() cleans every timer", () => {
    // Explicit holdMs: 0 on route overrides parent/outlet 150
    const explicitZero = resolveTransitionPolicy({
      route: { holdMs: 0 },
      parent: { holdMs: 150, indicatorDelayMs: 50 },
      outlet: { holdMs: 150, minimumIndicatorMs: 100, fallback: "OutletFallback" },
    });
    expect(explicitZero.holdMs).toBe(0);
    expect(explicitZero.fieldSources.holdMs).toBe("route");
    expect(explicitZero.indicatorDelayMs).toBe(50);
    expect(explicitZero.fieldSources.indicatorDelayMs).toBe("parent");
    expect(explicitZero.minimumIndicatorMs).toBe(100);
    expect(explicitZero.fieldSources.minimumIndicatorMs).toBe("outlet");
    expect(explicitZero.fallback).toBe("OutletFallback");
    expect(explicitZero.source).toBe("route");
    expect(explicitZero.warnings).toEqual([]);

    // Explicit override beats route
    const withOverride = resolveTransitionPolicy({
      override: { holdMs: 25 },
      route: { holdMs: 0 },
      outlet: { holdMs: 150 },
    });
    expect(withOverride.holdMs).toBe(25);
    expect(withOverride.source).toBe("override");

    // Legacy fallback works when modern options absent
    const legacyOnly = resolveTransitionPolicy({
      legacy: { transitionHoldMs: 100, loadingFallback: "LegacySpinner" },
    });
    expect(legacyOnly.holdMs).toBe(100);
    expect(legacyOnly.fallback).toBe("LegacySpinner");
    expect(legacyOnly.source).toBe("legacy");
    expect(legacyOnly.warnings).toEqual([]);

    // Conflicting aliases in dev produce warnings & modern fields win
    const collectedWarnings: string[] = [];
    const conflicting = resolveTransitionPolicy({
      dev: true,
      onWarning: (w) => collectedWarnings.push(w),
      outlet: { holdMs: 150, fallback: "ModernFallback" },
      legacy: { transitionHoldMs: 100, loadingFallback: "LegacyFallback" },
    });
    expect(conflicting.holdMs).toBe(150);
    expect(conflicting.fallback).toBe("ModernFallback");
    expect(conflicting.warnings.length).toBeGreaterThanOrEqual(2);
    expect(collectedWarnings).toEqual(conflicting.warnings);
    expect(conflicting.warnings.some((w) => w.includes("transitionHoldMs"))).toBe(true);
    expect(conflicting.warnings.some((w) => w.includes("loadingFallback"))).toBe(true);

    // Same-layer alias conflicts & negative/NaN duration clamping
    const invalid = resolveTransitionPolicy({
      dev: true,
      route: {
        holdMs: -50,
        transitionHoldMs: 200,
        indicatorDelayMs: Number.NaN,
        minimumIndicatorMs: Number.POSITIVE_INFINITY,
        minimumSkeletonMs: -10,
      },
    });
    expect(invalid.holdMs).toBe(0);
    expect(invalid.indicatorDelayMs).toBe(0);
    expect(invalid.minimumIndicatorMs).toBe(0);
    expect(invalid.minimumSkeletonMs).toBe(0);
    expect(invalid.warnings.length).toBeGreaterThanOrEqual(4);

    // Production mode (`dev: false`) suppresses warnings while still clamping safely
    const prodClamped = resolveTransitionPolicy({
      dev: false,
      route: { holdMs: -10, transitionHoldMs: 100 },
    });
    expect(prodClamped.holdMs).toBe(0);
    expect(prodClamped.warnings).toEqual([]);

    // Using explicitZero policy in coordinator skips hold immediately (no hold timer)
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock });
    const fallback = vi.fn();
    const releaseLease = vi.fn();
    const disposeAttempt = vi.fn();

    coordinator.startAttempt({
      from: "/issues",
      to: "/settings",
      hasPreviousScreen: true,
      policy: explicitZero,
      requiredKeys: ["settings"],
      onRevealFallback: fallback,
      onReleaseForegroundLease: releaseLease,
      onDisposeAttempt: disposeAttempt,
    });
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().phase).toBe("fallback");
    expect(coordinator.snapshot().policySource).toBe("route");
    // Indicator delay timer (50 ms) is active; dispose() must clean EVERY timer & release lease!
    expect(clock.activeTimerCount()).toBe(1);

    coordinator.dispose();
    expect(clock.activeTimerCount()).toBe(0);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(disposeAttempt).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().phase).toBe("idle");
    expect(coordinator.snapshot().indicatorVisible).toBe(false);

    // Idempotent second dispose
    coordinator.dispose();
    expect(disposeAttempt).toHaveBeenCalledTimes(1);
  });

  it("12. redirect within one intent shares remaining budget from startedAt, and errors show immediately cancelling minimum timers", () => {
    // 12a. Redirect sharing remaining budget from startedAt (both via subsequent startAttempt & continuation)
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const fallback = vi.fn();
      const onRedirect = vi.fn();
      const releaseLease = vi.fn();
      const disposeAttempt = vi.fn();

      const a1 = coordinator.startAttempt({
        from: "/home",
        to: "/old-issue",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["old"],
        onRedirect,
        onReleaseForegroundLease: releaseLease,
        onDisposeAttempt: disposeAttempt,
      });

      // Indicator shows at 50 ms
      clock.advanceTo(50);
      expect(coordinator.snapshot().indicatorVisible).toBe(true);

      // At 60 ms, server/loader redirects to "/new-issue"
      clock.advanceTo(60);
      a1.markRedirect("/new-issue");
      expect(onRedirect).toHaveBeenCalledTimes(1);
      expect(releaseLease).toHaveBeenCalledWith(a1.navigationId, "redirect");
      expect(disposeAttempt).toHaveBeenCalledWith(a1.navigationId, "redirect");
      expect(a1.isStale()).toBe(true);

      // Next attempt for "/new-issue" inherits startedAt=0 and deadlineAt=150 (90 ms left!)
      const a2 = coordinator.startAttempt({
        from: "/home",
        to: "/new-issue",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50 },
        requiredKeys: ["new"],
        onRevealFallback: fallback,
      });
      expect(a2.startedAt).toBe(0);
      expect(a2.deadlineAt).toBe(150);
      expect(a2.remainingHoldMs()).toBe(90);
      // Already-visible indicator carried over without restarting!
      expect(coordinator.snapshot().indicatorVisible).toBe(true);

      clock.advanceTo(149);
      expect(fallback).not.toHaveBeenCalled();

      clock.advanceTo(150);
      expect(fallback).toHaveBeenCalledTimes(1);
      expect(coordinator.snapshot().shellRevealedAt).toBe(150);
      coordinator.dispose();
    }

    // 12b. Error shows immediately, cancelling indicator/deadline timers & releasing foreground lease
    {
      const clock = new FakeTransitionClock();
      const coordinator = createTransitionCoordinator({ clock });
      const onError = vi.fn();
      const releaseLease = vi.fn();
      const disposeAttempt = vi.fn();

      const attempt = coordinator.startAttempt({
        from: "/issues",
        to: "/issues/404",
        hasPreviousScreen: true,
        policy: { holdMs: 150, indicatorDelayMs: 50, minimumIndicatorMs: 100 },
        requiredKeys: ["issue"],
        onError,
        onReleaseForegroundLease: releaseLease,
        onDisposeAttempt: disposeAttempt,
      });

      clock.advanceTo(70);
      expect(coordinator.snapshot().indicatorVisible).toBe(true);

      const err = new Error("Not found");
      attempt.markError(err);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBe(err);
      expect(releaseLease).toHaveBeenCalledWith(attempt.navigationId, "error");
      expect(disposeAttempt).toHaveBeenCalledWith(attempt.navigationId, "error");
      expect(coordinator.snapshot().indicatorVisible).toBe(false);
      expect(coordinator.snapshot().phase).toBe("idle");
      expect(clock.activeTimerCount()).toBe(0);

      coordinator.dispose();
    }
  });

  it("13. createManagedSkeletonTimer starts ONLY on actual display, never stacks timers, and bypasses immediately on error/redirect/supersession", () => {
    const clock = new FakeTransitionClock();
    const skeleton = createManagedSkeletonTimer(200, clock);

    // Ready before ever shown -> 0 timers, never hides ready page!
    const immediateHide = vi.fn();
    expect(skeleton.complete(immediateHide)).toBe(true);
    expect(immediateHide).toHaveBeenCalledTimes(1);
    expect(skeleton.state().visible).toBe(false);
    expect(clock.totalScheduled).toBe(0);

    // Hold lasts 150 ms; skeleton ONLY starts timing when shown at 150 ms!
    clock.advanceTo(150);
    skeleton.show();
    expect(skeleton.state().visible).toBe(true);
    expect(skeleton.state().displayedAt).toBe(150);
    expect(skeleton.state().remainingMs).toBe(200);

    // Lazy fallback transitions to data fallback at 220 ms: calling show() again NEVER restarts/stacks!
    clock.advanceTo(220);
    skeleton.show();
    expect(skeleton.state().displayedAt).toBe(150);
    expect(skeleton.state().remainingMs).toBe(130);

    // Data arrives at 250 ms -> holds visible for remaining 100 ms (until 350 ms)
    clock.advanceTo(250);
    const onHide = vi.fn();
    expect(skeleton.complete(onHide)).toBe(false);
    expect(skeleton.state().visible).toBe(true);
    expect(skeleton.state().holdingMinimum).toBe(true);
    expect(onHide).not.toHaveBeenCalled();

    clock.advanceTo(349);
    expect(skeleton.state().visible).toBe(true);
    expect(onHide).not.toHaveBeenCalled();

    clock.advanceTo(350);
    expect(skeleton.state().visible).toBe(false);
    expect(skeleton.state().holdingMinimum).toBe(false);
    expect(onHide).toHaveBeenCalledTimes(1);
    expect(clock.activeTimerCount()).toBe(0);

    // Error / redirect / supersession bypasses immediately & cancels minimum timer!
    clock.advanceTo(500);
    skeleton.show();
    clock.advanceTo(540);
    const cancelledHide = vi.fn();
    expect(skeleton.complete(cancelledHide)).toBe(false);
    expect(clock.activeTimerCount()).toBe(1);

    clock.advanceTo(560);
    skeleton.bypass("error");
    expect(skeleton.state().visible).toBe(false);
    expect(skeleton.state().holdingMinimum).toBe(false);
    expect(clock.activeTimerCount()).toBe(0);

    clock.advanceTo(800);
    expect(cancelledHide).not.toHaveBeenCalled();

    skeleton.dispose();
  });

  it("14. reactive LiveValue snapshot emits updates & DevTools history is passively bounded", () => {
    const clock = new FakeTransitionClock();
    const coordinator = createTransitionCoordinator({ clock, maxHistory: 3 });

    const snapshots: TransitionSnapshot[] = [];
    const unsub = coordinator.snapshot.subscribe((s) => snapshots.push(s));

    for (let i = 1; i <= 5; i += 1) {
      coordinator.startAttempt({
        from: `/p/${i - 1}`,
        to: `/p/${i}`,
        hasPreviousScreen: i > 1,
        requiredKeys: [],
      });
    }

    expect(snapshots).toHaveLength(5);
    expect(coordinator.snapshot().navigationId).toBe(5);
    expect(coordinator.snapshot.get().to).toBe("/p/5");

    // Bounded to maxHistory: 3 (records 3, 4, 5 retained)
    const history = coordinator.getHistory();
    expect(history.map((h) => h.navigationId)).toEqual([3, 4, 5]);

    unsub();
    coordinator.dispose();
  });
});
