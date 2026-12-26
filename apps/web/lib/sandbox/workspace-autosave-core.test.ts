import { expect, test } from "bun:test";
import {
  canPublishWorkspaceCheckpoint,
  isUnambiguousCheckpointGroup,
} from "./workspace-autosave-core";
const row = {
  id: "s1",
  snapshotUrl: "r2:old",
  lastActivityAt: new Date(1),
  sandboxProvisioningRunId: null,
  lifecycleState: "active",
  activeSandboxCommand: null,
};
const claimed = { ...row, activeSandboxCommand: { cmdId: "autosave:owner" } };
test("same machine and same writer generation can publish", () =>
  expect(
    canPublishWorkspaceCheckpoint([row], [claimed], "s1", "autosave:owner"),
  ).toBe(true));
test("changed activity, new pointer, lost lease or session replacement prevent publication", () => {
  for (const replacement of [
    { ...claimed, lastActivityAt: new Date(2) },
    { ...claimed, snapshotUrl: "r2:new" },
    { ...claimed, activeSandboxCommand: { cmdId: "new-command" } },
    { ...claimed, id: "s2" },
    { ...claimed, lifecycleState: "hibernating" },
    { ...claimed, sandboxProvisioningRunId: "new-provision" },
  ])
    expect(
      canPublishWorkspaceCheckpoint(
        [row],
        [replacement],
        "s1",
        "autosave:owner",
      ),
    ).toBe(false);
  expect(
    canPublishWorkspaceCheckpoint(
      [row],
      [claimed, { ...row, id: "s2" }],
      "s1",
      "autosave:owner",
    ),
  ).toBe(false);
});

test("different projects or unrelated standalone sessions sharing a physical machine are not assigned another workspace checkpoint", () => {
  expect(
    isUnambiguousCheckpointGroup(
      [
        { id: "a", projectId: "p" },
        { id: "b", projectId: "p" },
      ],
      "a",
    ),
  ).toBe(true);
  expect(
    isUnambiguousCheckpointGroup(
      [
        { id: "a", projectId: "p" },
        { id: "b", projectId: "q" },
      ],
      "a",
    ),
  ).toBe(false);
  expect(isUnambiguousCheckpointGroup([{ id: "a" }, { id: "b" }], "a")).toBe(
    false,
  );
});
