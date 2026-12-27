import type { ModelMessage } from "ai";

export function reconstructStepModelMessages(params: {
  streamedTextOrder: string[];
  streamedTextById: Map<string, string>;
  liveStepToolOrder: string[];
  liveStepToolParts: ReadonlyMap<string, unknown>;
}): { messages: ModelMessage[]; completedToolCount: number } {
  const assistantParts: Array<Record<string, unknown>> = [];
  const toolResultParts: Array<Record<string, unknown>> = [];

  for (const id of params.streamedTextOrder) {
    const text = params.streamedTextById.get(id) ?? "";
    if (text.length > 0) {
      assistantParts.push({ type: "text", text });
    }
  }

  for (const toolCallId of params.liveStepToolOrder) {
    const part = params.liveStepToolParts.get(toolCallId) as
      | {
          type?: string;
          toolCallId?: string;
          state?: string;
          input?: unknown;
          output?: unknown;
          preliminary?: boolean;
          errorText?: string;
        }
      | undefined;
    if (!part?.type || !part.type.startsWith("tool-")) continue;
    const toolName = part.type.slice("tool-".length);
    if (!toolName) continue;
    // A result cannot attest to its originating call when the streamed input
    // was lost. Do not invent arguments; the caller's completion-count guard
    // must stop recovery. Explicit null is distinct from missing input.
    if (part.input === undefined) continue;

    if (part.state === "output-available" && !part.preliminary) {
      assistantParts.push({
        type: "tool-call",
        toolCallId,
        toolName,
        input: part.input,
      });
      toolResultParts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        output: {
          type: "json",
          value: (part.output ?? null) as unknown,
        },
      });
    } else if (part.state === "output-error") {
      assistantParts.push({
        type: "tool-call",
        toolCallId,
        toolName,
        input: part.input,
      });
      toolResultParts.push({
        type: "tool-result",
        toolCallId,
        toolName,
        output: {
          type: "error-text",
          value:
            typeof part.errorText === "string" && part.errorText.trim()
              ? part.errorText
              : "Tool execution failed",
        },
      });
    }
  }

  const messages: ModelMessage[] = [];
  if (assistantParts.length > 0) {
    messages.push({
      role: "assistant",
      content: assistantParts,
    } as unknown as ModelMessage);
  }
  if (toolResultParts.length > 0) {
    messages.push({
      role: "tool",
      content: toolResultParts,
    } as unknown as ModelMessage);
  }
  return { messages, completedToolCount: toolResultParts.length };
}

/** Recovery is only possible once the current invocation recorded a finish
 * and every started tool is represented by a completed result. */
export function canRecoverCompletedStep(params: {
  metadataUnconfirmed: boolean;
  stepFinished: boolean;
  inStreamError: boolean;
  rawStreamError: boolean;
  finishReason: string;
  visibleText: boolean;
  mayHaveExecutedTool: boolean;
  completedToolCount: number;
  liveToolCount: number;
}): boolean {
  return (
    !params.metadataUnconfirmed &&
    params.stepFinished &&
    !params.inStreamError &&
    !params.rawStreamError &&
    params.finishReason !== "error" &&
    (params.visibleText || params.completedToolCount > 0) &&
    (!params.mayHaveExecutedTool ||
      (params.completedToolCount > 0 &&
        params.completedToolCount === params.liveToolCount))
  );
}
