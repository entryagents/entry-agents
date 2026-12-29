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
