import { expect, test } from "bun:test";
import { mustRetainBoxdWorkspace } from "./workspace-identity-policy";

test("interactive Boxd identity must not be discarded by an implicit reuse detachment", () => {
  const base = {
    reuseMode: "detach-and-provision-fresh",
    reviewIsolation: false,
  };
  expect(
    mustRetainBoxdWorkspace({
      ...base,
      state: { type: "boxd", machineId: "vm-existing" },
    }),
  ).toBe(true);
  expect(
    mustRetainBoxdWorkspace({
      ...base,
      state: { type: "boxd", machineName: "legacy" },
    }),
  ).toBe(true);
  expect(mustRetainBoxdWorkspace({ ...base, state: { type: "boxd" } })).toBe(
    false,
  );
  expect(
    mustRetainBoxdWorkspace({
      ...base,
      state: { type: "boxd", machineId: "vm-existing" },
      reviewIsolation: true,
    }),
  ).toBe(false);
  expect(
    mustRetainBoxdWorkspace({
      ...base,
      state: { type: "boxd", machineId: "vm-existing" },
      reuseMode: "dedicated",
    }),
  ).toBe(false);
});
