import { describe, expect, test } from "bun:test";
import { createWorkspaceRefreshScheduler } from "./workspace-refresh-scheduler";
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
describe("workspace refresh scheduler", () => {
  test("coalesces several mutation notifications into one refresh", async () => {
    let refreshes = 0;
    const scheduler = createWorkspaceRefreshScheduler(async () => {
      refreshes++;
    }, 10);
    scheduler.schedule();
    scheduler.schedule();
    await sleep(20);
    expect(refreshes).toBe(1);
    scheduler.dispose();
  });
  test("does not lose a mutation completed while a previous refresh runs", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshes = 0;
    const scheduler = createWorkspaceRefreshScheduler(async () => {
      refreshes++;
      if (refreshes === 1) await pending;
    }, 5);
    scheduler.schedule();
    await sleep(15);
    scheduler.schedule();
    release();
    await sleep(15);
    expect(refreshes).toBe(2);
    scheduler.dispose();
  });
  test("scope changes dispose pending refreshes", async () => {
    let refreshes = 0;
    const scheduler = createWorkspaceRefreshScheduler(async () => {
      refreshes++;
    }, 5);
    scheduler.schedule();
    scheduler.dispose();
    await sleep(15);
    expect(refreshes).toBe(0);
  });
});
