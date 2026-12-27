/** Generic durable fallback when a failed turn has a saved user message but
 * no persisted assistant reply. Do not infer why the workflow failed. */
export const SAVED_PROMPT_FAILURE_NOTICE =
  "Your last message was saved, but no response was completed. Send a follow-up to continue.";

/** A failed admission may already have moved the prompt into chat history.
 * Never describe an empty queue as containing saved prompts. */
export function formatQueuedBlockNotice(
  reason: string | null,
  queuedCount: number,
): string | null {
  if (!reason) return null;
  return queuedCount > 0 ? `Queued prompts saved. ${reason}` : reason;
}
