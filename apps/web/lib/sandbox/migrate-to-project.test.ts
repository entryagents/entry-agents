import { expect, mock, test } from "bun:test";
import type { SessionRecord } from "@/lib/db/sessions";
const realSandbox = await import("@entry-agents/sandbox");
const connect = mock(async () => {
  throw new Error("must not connect");
});
const update = mock(async () => {});
const billing = mock(async () => null);
const users = mock(async () => []);
mock.module("@entry-agents/sandbox", () => ({
  ...realSandbox,
  connectSandbox: connect,
}));
mock.module("@/lib/billing/credit-ledger", () => ({
  getUserBillingState: billing,
}));
mock.module("@/lib/db/sessions", () => ({
  getSessionsByUserId: users,
  updateSession: update,
}));
mock.module("@/lib/db/users", () => ({ isUserAdmin: async () => true }));
const { migrateSessionToProjectSandbox } = await import("./migrate-to-project");

test("moving a Boxd workspace folder never connects, snapshots, stops or replaces its machine", async () => {
  await migrateSessionToProjectSandbox({
    session: {
      id: "session",
      userId: "owner",
      sandboxState: {
        type: "boxd",
        machineId: "vm-retained",
        machineName: "retained",
      },
    } as unknown as SessionRecord,
    targetProjectId: "new-folder",
  });
  expect(connect).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(billing).not.toHaveBeenCalled();
  expect(users).not.toHaveBeenCalled();
});

test.each([
  { type: "modal", sandboxId: "retired-modal", volumeName: "vol" },
  { type: "novita", sandboxId: "retired-novita" },
])(
  "moving a retired workspace folder preserves reference without provider calls (%o)",
  async (sandboxState) => {
    await migrateSessionToProjectSandbox({
      session: {
        id: "session",
        userId: "owner",
        sandboxState,
      } as unknown as SessionRecord,
      targetProjectId: "new-folder",
    });
    expect(connect).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(billing).not.toHaveBeenCalled();
    expect(users).not.toHaveBeenCalled();
  },
);
