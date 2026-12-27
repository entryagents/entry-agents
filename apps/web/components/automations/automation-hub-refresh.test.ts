import { describe, expect, test } from "bun:test";
import {
  automationRefreshDelay,
  automationScheduleDeadline,
  createAutomationRefreshScheduler,
  createLatestRefresh,
} from "./automation-hub-refresh";

const NOW = Date.parse("2026-12-27T07:00:00Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();

function fixture() {
  let now = NOW;
  let visible = true;
  let online = true;
  let calls = 0;
  let active = false;
  let deadline: number | null = NOW + 20_000;
  let nextId = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();
  let reloadBehavior = async () => {};
  const scheduler = createAutomationRefreshScheduler({
    delay: () => automationRefreshDelay(active, deadline, now),
    available: () => visible && online,
    reload: async () => {
      calls++;
      await reloadBehavior();
    },
    setTimer: (cb, ms) => {
      const id = ++nextId;
      timers.set(id, { at: now + ms, cb });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (id) => timers.delete(id as unknown as number),
  });
  return {
    scheduler,
    timers,
    calls: () => calls,
    visible: (value: boolean) => (visible = value),
    online: (value: boolean) => (online = value),
    deadline: (value: number | null) => (deadline = value),
    active: (value: boolean) => (active = value),
    onReload: (callback: () => Promise<void>) => (reloadBehavior = callback),
    async advance(ms: number) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.cb();
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe("automation hub refresh", () => {
  test("uses earliest active schedule, ignoring paused and invalid times", () => {
    expect(
      automationScheduleDeadline([
        { status: "paused", nextRunAt: at(0) },
        { status: "auto_paused", nextRunAt: at(1) },
        { status: "active", nextRunAt: "bad" },
        { status: "active", nextRunAt: at(60_000) },
        { status: "active", nextRunAt: at(30_000) },
      ]),
    ).toBe(NOW + 30_000);
    expect(automationScheduleDeadline([])).toBeNull();
    expect(
      automationScheduleDeadline([{ status: "active", nextRunAt: null }]),
    ).toBe(Infinity);
  });

  test("polls active runs fast, idle schedules around due time, no pointless idle polling", () => {
    expect(automationRefreshDelay(true, null, NOW)).toBe(15_000);
    expect(automationRefreshDelay(false, NOW + 20_000, NOW)).toBe(23_000);
    expect(automationRefreshDelay(false, NOW + 1_000, NOW)).toBe(15_000);
    expect(automationRefreshDelay(false, NOW - 1_000, NOW)).toBe(30_000);
    expect(automationRefreshDelay(false, NOW + 3_600_000, NOW)).toBe(300_000);
    expect(automationRefreshDelay(false, Infinity, NOW)).toBe(300_000);
    expect(automationRefreshDelay(false, null, NOW)).toBeNull();
  });

  test("initially idle schedule revalidates even when run starts and completes before first refresh", async () => {
    const f = fixture();
    f.onReload(async () => {
      f.deadline(NOW + 3_600_000);
    });
    f.scheduler.schedule();
    await f.advance(22_999);
    expect(f.calls()).toBe(0);
    await f.advance(1);
    expect(f.calls()).toBe(1);
    expect(f.timers.size).toBe(1);
    await f.advance(15_000);
    expect(f.calls()).toBe(1);
  });

  test("does not poll while hidden or offline; wakes once on return", async () => {
    const f = fixture();
    f.scheduler.schedule();
    f.visible(false);
    await f.scheduler.wake();
    await f.advance(100_000);
    expect(f.calls()).toBe(0);
    expect(f.timers.size).toBe(0);
    f.online(false);
    f.visible(true);
    await f.scheduler.wake();
    expect(f.calls()).toBe(0);
    f.online(true);
    await Promise.all([f.scheduler.wake(), f.scheduler.wake()]);
    expect(f.calls()).toBe(1);
    expect(f.timers.size).toBe(1);
  });

  test("manual refresh races can only commit newest result and newest error", () => {
    const guard = createLatestRefresh();
    const first = guard.start();
    const second = guard.start();
    expect(first()).toBe(false);
    expect(second()).toBe(true);
    guard.invalidate();
    expect(second()).toBe(false);
  });

  test("stopping a scheduler during an active request cannot re-arm a timer", async () => {
    const f = fixture();
    let finish!: () => void;
    f.onReload(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = f.scheduler.wake();
    expect(f.calls()).toBe(1);
    f.scheduler.stop();
    finish();
    await pending;
    await f.advance(100_000);
    expect(f.calls()).toBe(1);
    expect(f.timers.size).toBe(0);
  });

  test("return after an interrupted GET revalidates even when no idle timer exists", async () => {
    const f = fixture();
    f.deadline(null);
    let finish!: () => void;
    f.onReload(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = f.scheduler.wake();
    f.visible(false);
    f.scheduler.pause();
    f.online(false);
    f.scheduler.pause();
    f.visible(true);
    await f.scheduler.wake();
    f.online(true);
    await Promise.all([f.scheduler.wake(), f.scheduler.wake()]);
    expect(f.calls()).toBe(1);
    f.onReload(async () => {});
    finish();
    await pending;
    expect(f.calls()).toBe(2);
    expect(f.timers.size).toBe(0);
  });

  test("no schedule still revalidates on visible/online wake", async () => {
    const f = fixture();
    f.deadline(null);
    f.scheduler.schedule();
    await f.advance(600_000);
    expect(f.calls()).toBe(0);
    await f.scheduler.wake();
    expect(f.calls()).toBe(1);
    expect(f.timers.size).toBe(0);
  });
});
