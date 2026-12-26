import type { Session } from "@/lib/db/schema";

/**
 * A follow-up is never the original unattended run: it cannot send review
 * comments or change automation memory. Preserve the original execution
 * limits, with a safe sandbox-free fallback if the run record is missing.
 */
export function getFollowUpConstraints(
  session: Pick<Session, "kind" | "readOnlyGithub" | "id" | "userId">,
  automationRun?: {
    sessionId: string | null;
    userId: string;
    executionMode: string;
  } | null,
): { readOnlyGithub?: true; sandboxFreeOnly?: true } {
  if (session.kind === "pr_review" || session.readOnlyGithub) {
    return { readOnlyGithub: true, sandboxFreeOnly: true };
  }
  if (session.kind === "automation") {
    if (
      automationRun?.sessionId === session.id &&
      automationRun.userId === session.userId &&
      automationRun.executionMode === "sandbox"
    )
      return {};
    return { sandboxFreeOnly: true };
  }
  return {};
}

export function isIsolatedRunSession(
  session: Pick<Session, "kind" | "readOnlyGithub">,
): boolean {
  return (
    session.kind === "pr_review" ||
    session.kind === "automation" ||
    session.readOnlyGithub === true
  );
}

export async function resolveFollowUpConstraints(
  session: Pick<Session, "kind" | "readOnlyGithub" | "id" | "userId">,
  chatId: string,
) {
  const originalAutomationRun =
    session.kind === "automation"
      ? await (
          await import("@/lib/db/automations")
        )
          .getAutomationRunByChatId(chatId)
          .catch(() => null)
      : null;
  return getFollowUpConstraints(session, originalAutomationRun);
}
