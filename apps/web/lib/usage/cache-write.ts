/** Cache writes and reads are disjoint portions of total prompt input. Do
 * not invent a missing receipt, double-count an inconsistent partition,
 * or round malformed counters into a billable quantity. */
export function normalizeCacheWriteInputTokens(usage: {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number | null;
}): number | null {
  const { inputTokens, cachedInputTokens, cacheWriteInputTokens } = usage;
  if (
    typeof cacheWriteInputTokens !== "number" ||
    !Number.isSafeInteger(cacheWriteInputTokens) ||
    !Number.isSafeInteger(cachedInputTokens) ||
    !Number.isSafeInteger(inputTokens) ||
    cachedInputTokens < 0 ||
    cacheWriteInputTokens < 0 ||
    cacheWriteInputTokens > inputTokens - cachedInputTokens
  )
    return null;
  return cacheWriteInputTokens;
}
