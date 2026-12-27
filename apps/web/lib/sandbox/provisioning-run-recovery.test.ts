import { beforeEach, expect, mock, test } from "bun:test";

let status: string | Promise<string> = "running";
let lookupError: Error | undefined;
let observedRuns: string[] = [];
let statusChecks = 0;
let payloadReads = 0;
mock.module("workflow/api", () => ({
  getRun: (runId: string) => {
    observedRuns.push(runId);
    if (lookupError) throw lookupError;
    return {
      get status() {
        statusChecks++;
        return status;
      },
      get returnValue() {
        payloadReads++;
        throw new Error("never hydrate payload");
      },
    };
  },
}));
const { observeProvisioningRun } = await import("./provisioning-run-recovery");

beforeEach(() => {
  status = "running";
  lookupError = undefined;
  observedRuns = [];
  statusChecks = 0;
  payloadReads = 0;
});

test.each(["pending", "running"])(
  "%s is live, exact run inspected once",
  async (value) => {
    status = value;
    expect(await observeProvisioningRun("exact-run")).toBe("live");
    expect(observedRuns).toEqual(["exact-run"]);
    expect(statusChecks).toBe(1);
    expect(payloadReads).toBe(0);
  },
);

test.each(["completed", "failed", "cancelled"])(
  "%s is terminal and never hydrated",
  async (value) => {
    status = value;
    expect(await observeProvisioningRun("exact-run")).toBe("terminal");
    expect(observedRuns).toEqual(["exact-run"]);
    expect(statusChecks).toBe(1);
    expect(payloadReads).toBe(0);
  },
);

test("future or malformed status cannot authorize retry", async () => {
  status = "unknown-new-status";
  expect(await observeProvisioningRun("exact-run")).toBe("unknown");
  expect(payloadReads).toBe(0);
});

test("missing run and status transport failures are unknown", async () => {
  lookupError = new Error("missing");
  expect(await observeProvisioningRun("exact-run")).toBe("unknown");
  lookupError = undefined;
  status = Promise.reject(new Error("transport"));
  expect(await observeProvisioningRun("exact-run")).toBe("unknown");
  expect(payloadReads).toBe(0);
});

test("stalled inspection is bounded and late result is harmless", async () => {
  let finish!: (value: string) => void;
  status = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const started = Date.now();
  expect(await observeProvisioningRun("exact-run")).toBe("unknown");
  expect(Date.now() - started).toBeLessThan(4500);
  finish("completed");
  await Promise.resolve();
  expect(payloadReads).toBe(0);
}, 5000);
