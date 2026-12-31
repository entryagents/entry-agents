import { expect, mock, test } from "bun:test";

mock.module("server-only", () => ({}));
const getRun = mock(() => {
  throw new Error("unexpected provider run lookup");
});
const start = mock(() => {
  throw new Error("unexpected workflow start");
});
const claim = mock(() => {
  throw new Error("unexpected workflow claim");
});
let state = {};
mock.module("workflow/api", () => ({ getRun }));
mock.module("@/lib/release-admission/start", () => ({
  startSandboxProvisioning: start,
}));
mock.module("@/app/workflows/sandbox-provisioning", () => ({
  sandboxProvisioningWorkflow: () => {},
}));
mock.module("@/lib/db/sessions", () => ({
  claimSessionSandboxProvisioningRunId: claim,
  getSessionById: async () => state,
}));
const { kickSandboxProvisioningWorkflow } = await import("./provisioning-kick");
test("marked personal VM never starts or inspects a legacy provisioning workflow", async () => {
  for (const lifecycleState of ["active", "provisioning", "hibernated"]) {
    for (const sandboxProvisioningRunId of [null, "old-claim"]) {
      state = {
        id: "fixture",
        userId: "owner",
        status: "running",
        lifecycleState,
        sandboxProvisioningRunId,
        sandboxState: {
          type: "boxd",
          machineId: "fixture",
          machineName: "fixture",
          personalWorkspace: null,
        },
      };
      expect(await kickSandboxProvisioningWorkflow("fixture")).toEqual({
        status: "skipped",
        reason: "provisioning-recovery-required",
      });
    }
  }
  expect(getRun).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
});
