import { describe, expect, test } from "bun:test";
import { resolveChatWorkspaceAdmissionPresentation } from "./workspace-admission-presentation";
import type { WorkspaceAdmission } from "./sandbox-admission-client";

const reserved: WorkspaceAdmission = {
  queueId: "fixture-queue",
  status: "reserved",
  position: 0,
};
const healthy = {
  admission: reserved,
  hasLiveTranscriptLine: true,
  awaitingInput: false,
  workerStartFailed: false,
  statusError: null,
  cancelError: null,
  cancelling: false,
};
describe("workspace admission placement", () => {
  test("merges ordinary live reservation into existing working line only", () => {
    expect(resolveChatWorkspaceAdmissionPresentation(healthy)).toEqual({
      startingInTranscript: true,
      showAdmissionNotice: false,
    });
    expect(
      resolveChatWorkspaceAdmissionPresentation({
        ...healthy,
        admission: null,
      }),
    ).toEqual({
      startingInTranscript: false,
      showAdmissionNotice: false,
    });
  });

  test.each([
    { hasLiveTranscriptLine: false },
    { awaitingInput: true },
    { workerStartFailed: true },
    { statusError: "Connection unavailable" },
    { cancelError: "Cancel failed" },
    { cancelling: true },
    { admission: { ...reserved, status: "waiting" as const, position: 2 } },
    { admission: { ...reserved, status: "uncertain" as const } },
  ])("does not hide actionable or non-live workspace states: %p", (change) => {
    expect(
      resolveChatWorkspaceAdmissionPresentation({ ...healthy, ...change }),
    ).toEqual({
      startingInTranscript: false,
      showAdmissionNotice: true,
    });
  });
});
