import type { WebAgentUIMessage } from "@/app/types";

const FAILURE =
  "Image generation is temporarily unavailable. Please try again later.";

/** Only the outbound model projection changes. Preserve historical DB rows,
 * successful outputs and all other tools. Never relay legacy failure details
 * to the model for it to quote to a customer. */
export function sanitizeFailedImageToolHistory(
  message: WebAgentUIMessage,
): WebAgentUIMessage {
  if (message.role !== "assistant") return message;
  let changed = false;
  const parts = (
    message.parts as unknown as Array<Record<string, unknown>>
  ).map((raw) => {
    if (
      raw.type !== "tool-generate_image" &&
      !(raw.type === "dynamic-tool" && raw.toolName === "generate_image")
    )
      return raw;
    if (raw.state === "output-error") {
      changed = true;
      return { ...raw, errorText: FAILURE };
    }
    if (raw.state === "output-available") {
      const output = raw.output;
      if (
        !output ||
        typeof output !== "object" ||
        (output as { success?: unknown }).success !== true ||
        typeof (output as { url?: unknown }).url !== "string" ||
        !(output as { url: string }).url.trim()
      ) {
        changed = true;
        return { ...raw, output: { success: false, error: FAILURE } };
      }
    }
    return raw;
  });
  return changed
    ? { ...message, parts: parts as unknown as WebAgentUIMessage["parts"] }
    : message;
}
