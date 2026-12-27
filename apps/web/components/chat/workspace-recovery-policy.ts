import {
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  PROVISIONING_STATE_UNKNOWN_NOTICE,
  PROVISIONING_STILL_RUNNING_NOTICE,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";

/** Exact persisted server signals only; never present an unverified reference
 * as a saved archive or a proof that files are recoverable. */
export function resolveWorkspaceRecoveryNotice(source: string | undefined) {
  switch (source) {
    case PROVISIONING_STILL_RUNNING_NOTICE:
      return {
        text: "Workspace still starting",
        detail: "Retry once it is ready.",
      };
    case PROVISIONING_STATE_UNKNOWN_NOTICE:
      return {
        text: "Workspace status unverified",
        detail: "No replacement started. Retry shortly.",
      };
    case PROVISIONING_RECOVERY_REQUIRED_NOTICE:
      return {
        text: "Workspace setup needs recovery",
        detail: "Previous setup ended; no replacement was started.",
        action: "report" as const,
      };
    case RETAINED_LEGACY_WORKSPACE_NOTICE:
      return {
        text: "Previous workspace needs recovery",
        detail: "Old provider retired. File recovery is unverified.",
        action: "report" as const,
      };
    default:
      return {
        text: "Workspace needs verification",
        detail: "Verify the existing workspace before continuing.",
      };
  }
}
