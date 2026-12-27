import {
  getFriendlyChatErrorCategory,
  type ChatErrorCategory,
} from "@/lib/chat/friendly-error";

/** Friendly allowlisted legacy/provider notices can be expected recoverable
 * statuses, but never grant billing actions from message text. */
export function expectedChatNoticeCategory(
  text: string,
): ChatErrorCategory | null {
  if (text === "Stopped." || text === "The request was stopped.")
    return "aborted";
  const category = getFriendlyChatErrorCategory(text);
  if (!category) return null;
  return [
    "aborted",
    "rate_limit",
    "quota",
    "usage_window",
    "credit_exhausted",
    "blocked",
    "model_unavailable",
    "context_overflow",
    "provider_unavailable",
  ].includes(category)
    ? category
    : null;
}

/** Unknown transport text is not proof of account entitlement. Only the
 * structured turn metadata can supply settings/upgrade links. */
export function compactUntypedChatNotice(text: string): string {
  const category = expectedChatNoticeCategory(text);
  if (category === "credit_exhausted") return "Credit limit reached";
  if (category === "usage_window") return "Usage limit reached";
  return text;
}

export function canRetryTransportNotice(
  category: ChatErrorCategory | null,
): boolean {
  // Genuine transient transport/service failures can retry using the existing
  // stream control. A quota, stop, policy or model-selection issue needs the
  // user's next decision, not an immediate blind replay.
  return (
    category === null ||
    category === "rate_limit" ||
    category === "provider_unavailable"
  );
}
