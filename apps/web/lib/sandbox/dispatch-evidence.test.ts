import { expect, test } from "bun:test";
import { dispatchArchiveEvidence, dispatchDigest } from "./dispatch-evidence";
const sha = "b".repeat(64);
const snapshot = `r2:workspaces/owner/projects/project/verified/machine/archive.tar.gz#sha256=${sha}`;
test("exact immutable project archive has only digested pointer/provenance", () => {
  const evidence = dispatchArchiveEvidence({
    userId: "owner",
    sessionId: "session",
    projectId: "project",
    snapshotUrl: snapshot,
    snapshotSizeBytes: 123,
  });
  expect(evidence).toEqual({
    pointerDigest: dispatchDigest(snapshot),
    sha256: sha,
    bytes: 123,
    exactWorkspaceScope: true,
    sourceMachineDigest: dispatchDigest("machine"),
  });
  expect(JSON.stringify(evidence)).not.toContain(snapshot);
});
test("wrong project, wrong owner, mutable legacy archive remain unverified", () => {
  for (const value of [
    snapshot.replace("/project/", "/other/"),
    snapshot.replace("/owner/", "/other/"),
    "r2:workspaces/owner/projects/project/workspace.tar.gz",
  ]) {
    expect(
      dispatchArchiveEvidence({
        userId: "owner",
        sessionId: "session",
        projectId: "project",
        snapshotUrl: value,
        snapshotSizeBytes: 123,
      }),
    ).toMatchObject({
      exactWorkspaceScope: false,
      sha256: null,
      sourceMachineDigest: null,
    });
  }
});
