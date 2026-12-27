/** Existing message-count policy for successfully persisted normal ingress.
 * The incoming user message is included in that count, so five is allowed.
 * This predicate is not a count of compactions or other non-message work,
 * and does not itself establish that fallback persistence has completed. */
export const FREE_DAILY_MESSAGE_LIMIT = 5;

export function isFreeDailyLimitExceeded(
  messageCount: number,
  limit: number = FREE_DAILY_MESSAGE_LIMIT,
): boolean {
  return messageCount > limit;
}

export function evaluatePersistedFreeDailyAllowance(messageCount: number): {
  blockedCode: "FREE_DAILY_LIMIT_REACHED";
  blockedNotice: string;
} | null {
  if (!isFreeDailyLimitExceeded(messageCount)) return null;
  return {
    blockedCode: "FREE_DAILY_LIMIT_REACHED",
    blockedNotice: `Daily free limit reached (${FREE_DAILY_MESSAGE_LIMIT} messages per day). Upgrade to Plus or Builder to continue chatting.`,
  };
}
