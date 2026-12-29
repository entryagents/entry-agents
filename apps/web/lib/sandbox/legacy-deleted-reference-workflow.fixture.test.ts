import { expect, mock, test } from "bun:test";
const settle = mock(async (_input: unknown) => true);
const receipt = mock(async (_input: unknown) => true);
mock.module("./legacy-deleted-reference", () => ({
  settleLegacyDeletedReference: settle,
}));
mock.module("@/lib/sandbox/legacy-deleted-reference", () => ({
  settleLegacyDeletedReference: settle,
}));
mock.module("@/lib/sandbox/verified-cleanup-maintenance", () => ({
  settleScheduledReceipt: receipt,
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionById: async () => {
    throw new Error("legacy reconciliation cannot enter generic cleanup");
  },
}));
const { archiveSandboxStopWorkflow } =
  await import("../../app/workflows/archive-sandbox-stop");
const input = {
  kind: "legacy-deleted-reference" as const,
  sessionId: "one",
  userId: "owner",
  machineId: "id",
  machineName: "name",
  lifecycleVersion: 1,
};
test("legacy reconciliation mode is separate from generic and receipt cleanup", async () => {
  expect(await archiveSandboxStopWorkflow("one", "fixture", input)).toEqual({
    action: "stopped",
  });
  expect(settle).toHaveBeenCalledTimes(1);
  expect(settle).toHaveBeenCalledWith(input);
  expect(receipt).not.toHaveBeenCalled();
  expect(await archiveSandboxStopWorkflow("wrong", "fixture", input)).toEqual({
    action: "skipped",
    reason: "receipt-session-mismatch",
  });
  expect(settle).toHaveBeenCalledTimes(1);
  settle.mockImplementationOnce(async () => {
    throw new Error("unknown");
  });
  expect(await archiveSandboxStopWorkflow("one", "fixture", input)).toEqual({
    action: "skipped",
    reason: "legacy-deletion-unconfirmed",
  });
  expect(receipt).not.toHaveBeenCalled();
});
