/** A purchase offer may follow only a user action that occurred in this tab.
 * Only message identities are stored for the one-time new-chat handoff. */
const PREFIX = "entry:current-upgrade-attempt:";
const HANDOFF_MAX_AGE = 10 * 60 * 1000;

export type CurrentUpgradeAttempt = {
  chatId: string;
  userMessageId: string;
  existingAssistantIds: ReadonlySet<string>;
};

type TurnMessage = {
  id: string;
  role: string;
  metadata?: { turnErrorCode?: unknown; turnError?: unknown };
};

export function findCurrentAttemptEntitlement(
  attempt: CurrentUpgradeAttempt | null,
  chatId: string,
  messages: readonly TurnMessage[],
): { assistantId: string; code: unknown; detail: string | null } | null {
  if (!attempt || attempt.chatId !== chatId) return null;
  let latestUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      latestUserIndex = i;
      break;
    }
  }
  if (
    latestUserIndex < 0 ||
    messages[latestUserIndex]?.id !== attempt.userMessageId
  )
    return null;
  const assistant = messages
    .slice(latestUserIndex + 1)
    .findLast((message) => message.role === "assistant");
  if (
    !assistant ||
    attempt.existingAssistantIds.has(assistant.id) ||
    !assistant.metadata?.turnErrorCode
  )
    return null;
  return {
    assistantId: assistant.id,
    code: assistant.metadata.turnErrorCode,
    detail:
      typeof assistant.metadata.turnError === "string"
        ? assistant.metadata.turnError
        : null,
  };
}

export function rememberInitialUpgradeAttempt(
  chatId: string,
  userMessageId: string,
): void {
  try {
    window.sessionStorage.setItem(
      PREFIX + chatId,
      JSON.stringify({ userMessageId, createdAt: Date.now() }),
    );
  } catch {
    // Private browsing/storage failure simply suppresses automatic conversion.
  }
}

export function consumeInitialUpgradeAttempt(
  chatId: string,
): CurrentUpgradeAttempt | null {
  try {
    const key = PREFIX + chatId;
    const raw = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.userMessageId !== "string" ||
      !parsed.userMessageId ||
      typeof parsed.createdAt !== "number" ||
      Date.now() - parsed.createdAt > HANDOFF_MAX_AGE ||
      parsed.createdAt > Date.now()
    )
      return null;
    return {
      chatId,
      userMessageId: parsed.userMessageId,
      existingAssistantIds: new Set(),
    };
  } catch {
    return null;
  }
}
