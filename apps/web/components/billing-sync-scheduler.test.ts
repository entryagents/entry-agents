import { expect, test } from "bun:test";
import { createBillingSyncScheduler } from "./billing-sync-scheduler";

test("coalesces stream bursts into at most one refresh per interval, including trailing update", () => {
  let time = 0;
  let refreshes = 0;
  let broadcasts = 0;
  const timers: Array<{ fn: () => void; delay: number }> = [];
  const sync = createBillingSyncScheduler({
    intervalMs: 5000,
    now: () => time,
    setTimer: (fn, delay) => {
      timers.push({ fn, delay });
    },
    revalidate: () => {
      refreshes++;
    },
    broadcast: () => {
      broadcasts++;
    },
  });
  sync(true);
  expect(refreshes).toBe(1);
  expect(broadcasts).toBe(1);
  time = 1000;
  for (let i = 0; i < 100; i++) sync(true);
  sync(false);
  expect(refreshes).toBe(1);
  expect(timers).toHaveLength(1);
  expect(timers[0]?.delay).toBe(4000);
  time = 5000;
  timers.shift()?.fn();
  expect(refreshes).toBe(2);
  expect(broadcasts).toBe(2);
  time = 10000;
  sync(false);
  expect(refreshes).toBe(3);
  expect(broadcasts).toBe(2);
});
