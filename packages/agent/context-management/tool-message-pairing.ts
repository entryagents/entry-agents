import type { ModelMessage } from "ai";

/**
 * Repair only the outbound projection, not the durable UI transcript. A tool
 * result belongs to the immediately preceding assistant's call block; a
 * matching ID elsewhere in history does not authorize pairing or replay.
 * Healthy messages retain array identity and exact provider metadata.
 */
export function normalizeToolMessagePairs(
  messages: ModelMessage[],
  options: {
    openAICompatible?: boolean;
    allowTrailingApprovals?: boolean;
  } = {},
): ModelMessage[] {
  const next: ModelMessage[] = [];
  const allowTrailingApprovals = options.allowTrailingApprovals !== false;
  let changed = false;
  for (let i = 0; i < messages.length; ) {
    const assistant = messages[i]!;
    if (assistant.role !== "assistant" || !Array.isArray(assistant.content)) {
      if (assistant.role === "tool") changed = true;
      else next.push(assistant);
      i++;
      continue;
    }

    let end = i + 1;
    while (messages[end]?.role === "tool") end++;
    const block = messages.slice(i + 1, end);
    const isTrailingBlock = end === messages.length;
    const callCounts = new Map<string, number>();
    const calls = new Map<
      string,
      Extract<(typeof assistant.content)[number], { type: "tool-call" }>
    >();
    const approvalCounts = new Map<string, number>();
    const requests = new Map<string, string>();
    for (const part of assistant.content) {
      if (part.type === "tool-call") {
        callCounts.set(
          part.toolCallId,
          (callCounts.get(part.toolCallId) ?? 0) + 1,
        );
        calls.set(part.toolCallId, part);
      } else if (part.type === "tool-approval-request") {
        approvalCounts.set(
          part.approvalId,
          (approvalCounts.get(part.approvalId) ?? 0) + 1,
        );
        requests.set(part.approvalId, part.toolCallId);
      }
    }
    for (const [id, count] of callCounts) {
      if (count > 1) calls.delete(id);
    }
    for (const [id, count] of approvalCounts) {
      if (count > 1 || !calls.has(requests.get(id)!)) requests.delete(id);
    }

    const externalResults = new Set<string>();
    const lastExternalResults = new Set<string>();
    const tailApprovalCounts = new Map<string, number>();
    const approvedTailCalls = new Set<string>();
    for (let j = 0; j < block.length; j++) {
      const toolMessage = block[j]!;
      if (toolMessage.role !== "tool") continue;
      for (const part of toolMessage.content) {
        if (part.type === "tool-result") {
          if (calls.get(part.toolCallId)?.toolName === part.toolName) {
            if (!externalResults.has(part.toolCallId) && j === block.length - 1)
              lastExternalResults.add(part.toolCallId);
            externalResults.add(part.toolCallId);
          }
        } else if (
          allowTrailingApprovals &&
          isTrailingBlock &&
          j === block.length - 1
        ) {
          const callId = requests.get(part.approvalId);
          if (callId)
            tailApprovalCounts.set(
              callId,
              (tailApprovalCounts.get(callId) ?? 0) + 1,
            );
        }
      }
    }

    for (const [id, count] of tailApprovalCounts) {
      if (count === 1 && !externalResults.has(id)) approvedTailCalls.add(id);
    }

    const survivingCalls = new Set<string>();
    for (const [id, call] of calls) {
      if (
        externalResults.has(id) ||
        approvedTailCalls.has(id) ||
        (call.providerExecuted && !options.openAICompatible)
      )
        survivingCalls.add(id);
    }

    const emittedNativeResults = new Set<string>();
    const assistantContent = assistant.content.filter((part) => {
      if (part.type === "tool-call") return survivingCalls.has(part.toolCallId);
      if (part.type === "tool-approval-request")
        return (
          requests.get(part.approvalId) === part.toolCallId &&
          survivingCalls.has(part.toolCallId)
        );
      if (part.type === "tool-result") {
        // Native providers can return results inside assistant content.
        // OpenAI-compatible Chat Completions adapters omit those parts.
        const call = calls.get(part.toolCallId);
        if (
          options.openAICompatible ||
          !call?.providerExecuted ||
          call.toolName !== part.toolName ||
          !survivingCalls.has(part.toolCallId) ||
          externalResults.has(part.toolCallId) ||
          emittedNativeResults.has(part.toolCallId)
        )
          return false;
        emittedNativeResults.add(part.toolCallId);
      }
      return true;
    });

    if (assistantContent.length !== assistant.content.length) changed = true;
    if (assistantContent.length > 0) {
      next.push(
        assistantContent.length === assistant.content.length
          ? assistant
          : { ...assistant, content: assistantContent },
      );
    } else changed = true;

    const emittedResults = new Set<string>();
    const emittedApprovals = new Set<string>();
    for (let j = 0; j < block.length; j++) {
      const message = block[j]!;
      if (message.role !== "tool") continue;
      const content = message.content.filter((part) => {
        if (part.type === "tool-result") {
          if (
            !survivingCalls.has(part.toolCallId) ||
            calls.get(part.toolCallId)?.toolName !== part.toolName ||
            emittedResults.has(part.toolCallId)
          )
            return false;
          emittedResults.add(part.toolCallId);
          return true;
        }
        const callId = requests.get(part.approvalId);
        if (
          !callId ||
          !survivingCalls.has(callId) ||
          emittedApprovals.has(part.approvalId)
        )
          return false;
        // collectToolApprovals checks only the LAST tool message for a
        // result. An earlier valid result already settles this call; do not
        // expose a trailing approval that would cause its execution again.
        if (
          isTrailingBlock &&
          j === block.length - 1 &&
          externalResults.has(callId) &&
          !lastExternalResults.has(callId)
        )
          return false;
        // Keep completed history and a final response the SDK can actually
        // consume. Never revive an approval from an older interrupted turn.
        if (
          !externalResults.has(callId) &&
          !(approvedTailCalls.has(callId) && j === block.length - 1) &&
          !(calls.get(callId)?.providerExecuted && !options.openAICompatible)
        )
          return false;
        emittedApprovals.add(part.approvalId);
        return true;
      });
      if (content.length !== message.content.length) changed = true;
      if (content.length)
        next.push(
          content.length === message.content.length
            ? message
            : { ...message, content },
        );
      else changed = true;
    }
    i = end;
  }
  return changed ? next : messages;
}

/** Entry's shared Chat Completions adapter exposes this wire identity. */
export function isOpenAICompatibleToolHistory(model: unknown): boolean {
  return Boolean(
    model &&
    typeof model === "object" &&
    "provider" in model &&
    model.provider === "openai.chat",
  );
}
