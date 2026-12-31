import { describe, expect, test } from "bun:test";
import {
  hasCurrentWorkspaceCapacityStop,
  resolveChatWorkspaceActivity,
  resolveChatWorkspaceAdmissionPresentation,
} from "./workspace-admission-presentation";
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

  test("the explicit admission notice suppresses retained stream setup copy", () => {
    const stale = resolveChatWorkspaceAdmissionPresentation({
      ...healthy,
      statusError: "Could not refresh",
    });
    expect(resolveChatWorkspaceActivity(stale, "Starting workspace")).toBe(
      "Working",
    );
    expect(
      resolveChatWorkspaceActivity(
        resolveChatWorkspaceAdmissionPresentation(healthy),
        "Old setup",
      ),
    ).toBe("Starting workspace");
    expect(
      resolveChatWorkspaceActivity(
        resolveChatWorkspaceAdmissionPresentation({
          ...healthy,
          admission: null,
        }),
        "Preparing files",
      ),
    ).toBe("Preparing files");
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

describe("current workspace capacity stop", () => {
  const capacityStop = {
    latestMessage: {
      role: "assistant" as const,
      metadata: { turnErrorCode: "SANDBOX_CAPACITY_UNAVAILABLE" as const },
    },
    hasSandbox: false,
    isBusy: false,
    hasAdmission: false,
    lifecycle: {
      isCreatingSandbox: false,
      isRestoringSnapshot: false,
      isReconnectingSandbox: false,
      isServerRestoring: false,
      isHibernatingUi: false,
      isServerMigrating: false,
      isCompacting: false,
      isReconnecting: false,
      hasRestoreError: false,
      hasSandboxCreateError: false,
      hasQueuedWork: false,
    },
  };

  test("explains an inactive workspace from the latest assistant receipt", () => {
    expect(hasCurrentWorkspaceCapacityStop(capacityStop)).toBe(true);
  });

  test.each([
    { hasSandbox: true },
    { isBusy: true },
    { hasAdmission: true },
    { latestMessage: undefined },
    { latestMessage: { role: "user" as const } },
    {
      latestMessage: {
        role: "assistant" as const,
        metadata: { turnError: "Workspace capacity unavailable" },
      },
    },
  ])("does not display a stale or inferred capacity stop: %p", (change) => {
    expect(
      hasCurrentWorkspaceCapacityStop({ ...capacityStop, ...change }),
    ).toBe(false);
  });
  test.each([
    "isCreatingSandbox",
    "isRestoringSnapshot",
    "isReconnectingSandbox",
    "isServerRestoring",
    "isHibernatingUi",
    "isServerMigrating",
    "isCompacting",
    "isReconnecting",
    "hasRestoreError",
    "hasSandboxCreateError",
    "hasQueuedWork",
  ] as const)("hides an old capacity stop during %s", (blocker) => {
    expect(
      hasCurrentWorkspaceCapacityStop({
        ...capacityStop,
        lifecycle: { ...capacityStop.lifecycle, [blocker]: true },
      }),
    ).toBe(false);
  });
});
