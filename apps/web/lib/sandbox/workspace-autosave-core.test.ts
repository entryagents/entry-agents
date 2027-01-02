import { expect, test } from "bun:test";
import {
  canPublishWorkspaceCheckpoint,
  isCheckpointableLifecycle,
  isUnambiguousCheckpointGroup,
} from "./workspace-autosave-core";
const row = {
  id: "s1",
  status: "completed",
  projectId: "p",
  repoOwner: null,
  repoName: null,
  lifecycleVersion: 0,
  lifecycleRunId: null,
  snapshotCreatedAt: new Date(1),
  snapshotSizeBytes: 11,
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
    { ...claimed, status: "archived" },
    { ...claimed, projectId: "q" },
    { ...claimed, lifecycleVersion: 1 },
    { ...claimed, lifecycleRunId: "other-run" },
    { ...claimed, snapshotCreatedAt: new Date(2) },
    { ...claimed, snapshotSizeBytes: 12 },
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

test("marked alias prevents legacy autosave publication even on the same project", () => {
  const marked = {
    ...row,
    id: "s2",
    sandboxState: { type: "boxd", personalWorkspace: null },
  };
  expect(isUnambiguousCheckpointGroup([row, marked], "s1")).toBe(false);
  expect(
    canPublishWorkspaceCheckpoint(
      [row, { ...row, id: "s2" }],
      [claimed, marked],
      "s1",
      "autosave:owner",
    ),
  ).toBe(false);
});

test("checkpoint eligibility rejects inactive lifecycle even when a legacy handle is retained", () => {
  expect(isCheckpointableLifecycle("active")).toBe(true);
  expect(isCheckpointableLifecycle(null)).toBe(true);
  expect(isCheckpointableLifecycle(undefined)).toBe(true);
  for (const lifecycleState of [
    "hibernated",
    "failed",
    "archived",
    "hibernating",
    "migrating",
    "restoring",
    "provisioning",
    "unknown",
  ]) {
    expect(isCheckpointableLifecycle(lifecycleState)).toBe(false);
    expect(
      canPublishWorkspaceCheckpoint(
        [{ ...row, lifecycleState }],
        [{ ...claimed, lifecycleState }],
        "s1",
        "autosave:owner",
      ),
    ).toBe(false);
  }
});

test("a same-scope archived sibling does not invalidate the selected active workspace", () => {
  const archivedSibling = {
    ...row,
    id: "s2",
    status: "archived",
    lifecycleState: "archived",
  };
  expect(
    canPublishWorkspaceCheckpoint(
      [row, archivedSibling],
      [claimed, archivedSibling],
      "s1",
      "autosave:owner",
    ),
  ).toBe(true);
});
