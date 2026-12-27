import type { FeedbackDraft } from "@/components/feedback-dialog";
import {
  PROVISIONING_RECOVERY_REQUIRED_NOTICE,
  PROVISIONING_STATE_UNKNOWN_NOTICE,
  PROVISIONING_STILL_RUNNING_NOTICE,
  RETAINED_LEGACY_WORKSPACE_NOTICE,
} from "@/lib/sandbox/provisioning-blockers";

export type WorkspaceRecoveryReportKind = "setup-ended" | "retired-provider";

const REPORT_PRESETS: Record<WorkspaceRecoveryReportKind, FeedbackDraft> = {
  "setup-ended": {
    category: "bug",
    sentiment: "neutral",
    title: "Workspace setup needs recovery",
    message:
      "Previous workspace setup ended before recovery could be verified. No replacement workspace was started.",
  },
  "retired-provider": {
    category: "bug",
    sentiment: "neutral",
    title: "Previous workspace needs recovery",
    message:
      "The previous workspace belongs to a retired provider. File recovery is unverified.",
  },
};

/** No chat text, provider error, identifiers or other customer data are read. */
export function getWorkspaceRecoveryReportPreset(
  kind: WorkspaceRecoveryReportKind,
): FeedbackDraft {
  return REPORT_PRESETS[kind];
}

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
        reportKind: "setup-ended" as const,
      };
    case RETAINED_LEGACY_WORKSPACE_NOTICE:
      return {
        text: "Previous workspace needs recovery",
        detail: "Old provider retired. File recovery is unverified.",
        action: "report" as const,
        reportKind: "retired-provider" as const,
      };
    default:
      return {
        text: "Workspace needs verification",
        detail: "Verify the existing workspace before continuing.",
      };
  }
}
