const STORAGE_KEY = "entry:user-stopped-chats";
const stoppedChatsInMemory = new Set<string>();
// A remote cancellation is not proof of an explicit local Stop. Keep this
// passive-only observation separate and never persist it as user intent.
const remotelyCancelledChats = new Set<string>();
const explicitActionEpochs = new Map<string, number>();
const pendingExplicitSends = new Map<string, number>();

export function hasPendingExplicitChatSend(chatId: string): boolean {
  return pendingExplicitSends.has(chatId);
}

/** Only a dedicated explicit UI send entry may allocate a one-shot intent.
 * The generic SDK send/resume functions never obtain or consume one. */
export function beginExplicitChatSend(chatId: string): number {
  clearChatStoppedByUser(chatId);
  const intent = getChatExplicitActionEpoch(chatId);
  pendingExplicitSends.set(chatId, intent);
  return intent;
}

export function consumeExplicitChatSend(
  chatId: string,
  intent: number,
): boolean {
  if (
    pendingExplicitSends.get(chatId) !== intent ||
    getChatExplicitActionEpoch(chatId) !== intent ||
    isChatStoppedByUser(chatId)
  )
    return false;
  pendingExplicitSends.delete(chatId);
  return true;
}

export function discardExplicitChatSend(chatId: string, intent: number): void {
  if (pendingExplicitSends.get(chatId) === intent)
    pendingExplicitSends.delete(chatId);
}

export function getChatExplicitActionEpoch(chatId: string): number {
  return explicitActionEpochs.get(chatId) ?? 0;
}

export function markRemoteChatCancellation(chatId: string): boolean {
  if (!chatId || hasPendingExplicitChatSend(chatId)) return false;
  remotelyCancelledChats.add(chatId);
  return true;
}

export function hasRemoteChatCancellation(chatId: string): boolean {
  return remotelyCancelledChats.has(chatId);
}

/** No automatic reader attachment or SDK continuation after either stop
 * observation. Only the existing explicit user action clears these guards. */
export function isChatAutoRecoveryBlocked(chatId: string): boolean {
  return (
    isChatStoppedByUser(chatId) ||
    hasRemoteChatCancellation(chatId) ||
    hasPendingExplicitChatSend(chatId)
  );
}

function readStorage(): Set<string> {
  if (typeof window === "undefined") {
    return stoppedChatsInMemory;
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return stoppedChatsInMemory;
    }
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const id of parsed) {
        if (typeof id === "string" && id.length > 0) {
          stoppedChatsInMemory.add(id);
        }
      }
    }
  } catch {
    // Ignore storage read failures (private mode / disabled storage).
  }
  return stoppedChatsInMemory;
}

function writeStorage(chatIds: Set<string>): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const list = Array.from(chatIds).slice(-50);
    if (list.length === 0) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    }
  } catch {
    // Ignore storage write failures.
  }
}

/**
 * Records that the user explicitly clicked Stop for `chatId`.
 * Stored both in-memory and in sessionStorage so route transitions or
 * recovery listeners never forget an explicit user stop and restart the chat.
 */
export function markChatStoppedByUser(chatId: string): void {
  if (!chatId) return;
  pendingExplicitSends.delete(chatId);
  explicitActionEpochs.set(chatId, getChatExplicitActionEpoch(chatId) + 1);
  const set = readStorage();
  set.add(chatId);
  writeStorage(set);
}

/**
 * Clears the explicit stop latch ONLY on explicit user intent (sending a new
 * prompt or manually clicking Retry).
 */
export function clearChatStoppedByUser(chatId: string): void {
  if (!chatId) return;
  remotelyCancelledChats.delete(chatId);
  pendingExplicitSends.delete(chatId);
  explicitActionEpochs.set(chatId, getChatExplicitActionEpoch(chatId) + 1);
  const set = readStorage();
  if (set.delete(chatId)) {
    writeStorage(set);
  }
}

export function isChatStoppedByUser(chatId: string): boolean {
  if (!chatId) return false;
  return readStorage().has(chatId);
}
