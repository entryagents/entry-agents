import Link from "next/link";
import {
  ChatNotice,
  chatNoticeActionClass,
} from "@/components/chat/chat-notice";
import type { SandboxCreateErrorDetails } from "./sandbox-create";
import { isSafeHttpUrl, sanitizeInternalRedirect } from "@/lib/redirect-safety";
import { PROVISIONING_STATE_UNKNOWN_NOTICE } from "@/lib/sandbox/provisioning-blockers";

function isSafeActionUrl(url: string): boolean {
  if (sanitizeInternalRedirect(url, "") === url) {
    return true;
  }

  return isSafeHttpUrl(url);
}

function resolveWorkspaceNotice(
  error: SandboxCreateErrorDetails,
  reconnect: boolean,
) {
  if (reconnect)
    return { text: "Reconnect GitHub to continue", kind: "status" as const };
  switch (error.workspaceStatus) {
    case "WORKSPACE_SETUP_IN_PROGRESS":
      return { text: "Workspace still starting", kind: "status" as const };
    case "WORKSPACE_RECOVERY_REQUIRED":
      return error.message === PROVISIONING_STATE_UNKNOWN_NOTICE
        ? {
            text: "Workspace status unverified",
            detail: "Retry shortly.",
            kind: "status" as const,
          }
        : {
            text: "Workspace needs recovery",
            detail: "Contact support.",
            kind: "status" as const,
          };
    case "SANDBOX_ADMISSION_RECOVERY_REQUIRED":
      return {
        text: "Workspace allocation unverified",
        detail: "Contact support.",
        kind: "status" as const,
      };
    case "SANDBOX_ADMISSION_CANCELLED":
      return {
        text: "Workspace request cancelled or expired",
        detail: "Retry if still needed.",
        kind: "status" as const,
      };
    case "SANDBOX_CONCURRENCY_LIMIT_REACHED":
      return {
        text: "Workspace capacity unavailable",
        detail: "Retry when capacity is available.",
        kind: "status" as const,
      };
  }
  switch (error.code) {
    case "SANDBOX_CAP_REACHED":
      return { text: "Workspace allowance reached", kind: "status" as const };
    case "PLAN_BALANCE_EXHAUSTED":
      return { text: "Credit exhausted", kind: "status" as const };
    case "PLAN_WINDOW_LIMIT_REACHED":
      return { text: "Usage limit reached", kind: "status" as const };
    case "SCALE_REQUIRED_FOR_HEAVY_VM":
      return {
        text: "Larger workspace requires Scale",
        kind: "status" as const,
      };
  }
  // Raw provider failures can contain internal configuration or request
  // details. The existing caller still has the diagnostic; not the card.
  return {
    text: "Workspace could not start",
    detail: "Check workspace status before retrying.",
    kind: "error" as const,
  };
}

export function SandboxCreateErrorBanner({
  error,
  onDismiss,
  onViewOptions,
}: {
  error: SandboxCreateErrorDetails;
  onDismiss: () => void;
  onViewOptions?: () => void;
}) {
  const actionUrl =
    error.actionUrl && isSafeActionUrl(error.actionUrl)
      ? error.actionUrl
      : null;

  const notice = resolveWorkspaceNotice(error, Boolean(actionUrl));
  return (
    <ChatNotice
      title={notice.text}
      detail={notice.detail}
      kind={notice.kind}
      onDismiss={onDismiss}
      dismissLabel="Dismiss workspace notice"
      action={
        onViewOptions || actionUrl ? (
          <>
            {onViewOptions && (
              <button
                type="button"
                onClick={onViewOptions}
                className={chatNoticeActionClass}
              >
                View options
              </button>
            )}
            {actionUrl && (
              <Link href={actionUrl} className={chatNoticeActionClass}>
                Reconnect GitHub
              </Link>
            )}
          </>
        ) : undefined
      }
    />
  );
}
