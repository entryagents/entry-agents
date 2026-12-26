import { describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { delayUntilAbort, waitWithinDeadline } from "./monitor-deadline";

describe("monitor deadline lifecycle", () => {
  test("1,000 successful polls release listeners immediately", async () => {
    const controller = new AbortController();
    for (let index = 0; index < 1_000; index++) {
      expect(
        await waitWithinDeadline(async () => index, 60_000, controller.signal),
      ).toBe(index);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    }
  });

  test("elapsed sleeps release listeners without needing a stop", async () => {
    const controller = new AbortController();
    for (let index = 0; index < 50; index++) {
      await delayUntilAbort(0, controller.signal);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    }
  });

  test("does not start a new remote call after shutdown", async () => {
    const controller = new AbortController();
    let started = 0;
    controller.abort();
    expect(
      await waitWithinDeadline(async () => ++started, 1_000, controller.signal),
    ).toBeUndefined();
    expect(started).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  test("shutdown before the scheduled operation begins does not dispatch", async () => {
    const controller = new AbortController();
    let starts = 0;
    const values = Array.from({ length: 100 }, () =>
      waitWithinDeadline(async () => ++starts, 60_000, controller.signal),
    );
    controller.abort();
    expect(await Promise.all(values)).toEqual(
      Array.from({ length: 100 }, () => undefined),
    );
    expect(starts).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  test("verified cancellation cleanup dispatches independently of stopped polls", async () => {
    const polling = new AbortController();
    const calls: string[] = [];
    polling.abort();
    await waitWithinDeadline(
      async () => calls.push("new poll"),
      60_000,
      polling.signal,
    );
    // A verified cancellation's exact-run fenced release intentionally does
    // not use the polling signal. Stopping polls cannot suppress the release.
    await waitWithinDeadline(async () => calls.push("release"), 4_000);
    expect(calls).toEqual(["release"]);
  });

  test("shutdown drains a hung read without misrepresenting its settlement", async () => {
    const controller = new AbortController();
    let finish!: (value: number) => void;
    let completed = false;
    const operation = new Promise<number>((resolve) => {
      finish = resolve;
    }).then((value) => {
      completed = true;
      return value;
    });
    const waiting = waitWithinDeadline(
      () => operation,
      60_000,
      controller.signal,
    );
    await Promise.resolve();
    controller.abort();
    expect(await waiting).toBeUndefined();
    expect(completed).toBe(false);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    finish(7);
    expect(await operation).toBe(7);
    expect(completed).toBe(true);
  });

  test("observes late rejection and preserves early rejection", async () => {
    let rejectLate!: (error: Error) => void;
    const controller = new AbortController();
    const operation = new Promise<never>((_resolve, reject) => {
      rejectLate = reject;
    });
    expect(
      await waitWithinDeadline(() => operation, 0, controller.signal),
    ).toBeUndefined();
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    rejectLate(new Error("late"));
    await Promise.resolve();
    await expect(
      waitWithinDeadline(
        async () => {
          throw new Error("early");
        },
        60_000,
        controller.signal,
      ),
    ).rejects.toThrow("early");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
