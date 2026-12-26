export type GatewayProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate";

/** The advertised catalog is authoritative. Legacy metadata-free hosts retain
 * their historical preference. Never probe inference to select a protocol. */
export function resolveGatewayProtocol(
  modelId: string,
  protocols?: readonly string[],
): GatewayProtocol {
  const preferred: GatewayProtocol = modelId.includes("claude")
    ? "anthropic-messages"
    : modelId.startsWith("gemini-") || modelId.startsWith("gemma-")
      ? "gemini-generate"
      : "openai-chat";
  if (protocols === undefined) return preferred;
  if (protocols.includes(preferred)) return preferred;
  for (const protocol of [
    "openai-chat",
    "openai-responses",
    "anthropic-messages",
    "gemini-generate",
  ] as const) {
    if (protocols.includes(protocol)) return protocol;
  }
  throw new Error(
    `Gateway model ${modelId} has no supported language-model protocol.`,
  );
}
