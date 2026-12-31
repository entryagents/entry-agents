import type { WebAgentUIMessage } from "@/app/types";
import type { WorkspaceAdmission } from "./sandbox-admission-client";

/** Place ordinary reservation progress in the one visible live transcript
 * line. Queue actions, uncertainty, errors, and user approvals must remain
 * independently visible; an idle explicit create needs its own status. */
export function resolveChatWorkspaceAdmissionPresentation(input: {
  admission: WorkspaceAdmission | null;
  hasLiveTranscriptLine: boolean;
  awaitingInput: boolean;
  workerStartFailed: boolean;
  statusError: string | null;
  cancelError: string | null;
  cancelling: boolean;
}): { startingInTranscript: boolean; showAdmissionNotice: boolean } {
  const startingInTranscript =
    input.admission?.status === "reserved" &&
    input.hasLiveTranscriptLine &&
    !input.awaitingInput &&
    !input.workerStartFailed &&
    !input.statusError &&
    !input.cancelError &&
    !input.cancelling;
  return {
    startingInTranscript,
    showAdmissionNotice: Boolean(input.admission) && !startingInTranscript,
  };
}

/** An explicit admission notice owns workspace status; a retained stream
 * setup message must not imply current progress beside a stale queue. */
export function resolveChatWorkspaceActivity(
  presentation: ReturnType<typeof resolveChatWorkspaceAdmissionPresentation>,
  streamMessage?: string | null,
): string {
  if (presentation.startingInTranscript) return "Starting workspace";
  if (presentation.showAdmissionNotice) return "Working";
  return streamMessage ?? "Working";
}

export const WORKSPACE_CAPACITY_TITLE = "Workspace capacity unavailable";
export const WORKSPACE_CAPACITY_FOLLOW_UP =
  "Send a follow-up when capacity is available.";

/** Only the current terminal assistant receipt can explain an inactive
 * workspace. Never infer capacity from prose, older turns, or a live setup. */
export function hasCurrentWorkspaceCapacityStop(input: {
  latestMessage: Pick<WebAgentUIMessage, "role" | "metadata"> | undefined;
  hasSandbox: boolean;
  isBusy: boolean;
  hasAdmission: boolean;
  lifecycle: {
    isCreatingSandbox: boolean;
    isRestoringSnapshot: boolean;
    isReconnectingSandbox: boolean;
    isServerRestoring: boolean;
    isHibernatingUi: boolean;
    isServerMigrating: boolean;
    isCompacting: boolean;
    isReconnecting: boolean;
    hasRestoreError: boolean;
    hasSandboxCreateError: boolean;
    hasQueuedWork: boolean;
  };
}): boolean {
  return (
    !input.hasSandbox &&
    !input.isBusy &&
    !input.hasAdmission &&
    !Object.values(input.lifecycle).some(Boolean) &&
    input.latestMessage?.role === "assistant" &&
    input.latestMessage.metadata?.turnErrorCode ===
      "SANDBOX_CAPACITY_UNAVAILABLE"
  );
}
