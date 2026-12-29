import type { WebAgentUIMessage, WebAgentUIMessagePart } from "@/app/types";

/** JSON-only, server-authored identity of one appended compatibility text part. */
export type SyntheticTerminalTextReceipt = { id: string; text: string };
const namespace = "entryTerminalNotice";

export function createSyntheticTerminalTextReceipt(
  runId: string,
  kind:
    | "setup-blocked"
    | "workspace-blocked"
    | "step-budget"
    | "managed-terminal"
    | "setup-error",
  text: string,
): SyntheticTerminalTextReceipt {
  return { id: `${runId}:${kind}`, text };
}

export function syntheticTerminalProviderMetadata(
  receipt: SyntheticTerminalTextReceipt,
) {
  return { [namespace]: { id: receipt.id } };
}

export function syntheticTerminalTextPart(
  receipt: SyntheticTerminalTextReceipt,
) {
  return {
    type: "text" as const,
    text: receipt.text,
    providerMetadata: syntheticTerminalProviderMetadata(receipt),
  };
}

/** Keep internal marked parts separate from ordinary replayed prose, even
 * when an older client lost the corresponding message receipt. */
export function hasSyntheticTerminalTextMarker(
  part: WebAgentUIMessagePart,
): boolean {
  return (
    part.type === "text" &&
    typeof part.providerMetadata?.[namespace]?.id === "string"
  );
}

export function matchesSyntheticTerminalTextReceipt(
  metadata: WebAgentUIMessage["metadata"],
  part: WebAgentUIMessagePart,
): boolean {
  const receipt = metadata?.syntheticTerminalText;
  return Boolean(
    receipt &&
    typeof receipt.id === "string" &&
    receipt.id &&
    typeof receipt.text === "string" &&
    receipt.text.trim() &&
    (metadata?.turnError !== undefined
      ? metadata.turnError === receipt.text
      : metadata?.turnErrorCode) &&
    part.type === "text" &&
    part.text === receipt.text &&
    part.providerMetadata?.[namespace]?.id === receipt.id,
  );
}

/** The message receipt and the exact text part must agree. Missing/duplicated
 * identity, stale error metadata or old unmarked histories retain all text. */
export function resolveSyntheticTerminalTextIndex(
  metadata: WebAgentUIMessage["metadata"],
  parts?: WebAgentUIMessagePart[],
): number | undefined {
  const receipt = metadata?.syntheticTerminalText;
  if (!receipt || !parts) return undefined;
  const matching = parts.flatMap((part, index) =>
    part.type === "text" &&
    part.providerMetadata?.[namespace]?.id === receipt.id
      ? [index]
      : [],
  );
  if (matching.length !== 1) return undefined;
  const index = matching[0]!;
  return matchesSyntheticTerminalTextReceipt(metadata, parts[index]!)
    ? index
    : undefined;
}

/** Never pass this internal UI provenance namespace to a model provider. */
export function stripSyntheticTerminalProviderMetadata(
  part: WebAgentUIMessagePart,
): WebAgentUIMessagePart {
  if (
    !part ||
    typeof part !== "object" ||
    part.type !== "text" ||
    !part.providerMetadata ||
    typeof part.providerMetadata !== "object" ||
    !(namespace in part.providerMetadata)
  )
    return part;
  const { [namespace]: _internal, ...rest } = part.providerMetadata;
  const { providerMetadata: _metadata, ...textPart } = part;
  return Object.keys(rest).length
    ? { ...textPart, providerMetadata: rest }
    : textPart;
}

/** Browser history is not a terminal settlement receipt. Strip only this
 * server-owned namespace at ingress, without changing visible prose or
 * unrelated metadata. Authoritative workflow streams/storage mint receipts. */
export function stripBrowserSyntheticTerminalReceipt(
  message: WebAgentUIMessage,
): WebAgentUIMessage {
  const parts = message.parts.map(stripSyntheticTerminalProviderMetadata);
  const metadata = message.metadata;
  const hasReceipt =
    metadata &&
    typeof metadata === "object" &&
    "syntheticTerminalText" in metadata;
  if (!hasReceipt && parts.every((part, i) => part === message.parts[i])) {
    return message;
  }
  if (!hasReceipt) return { ...message, parts };
  const { syntheticTerminalText: _receipt, ...rest } = metadata;
  return { ...message, metadata: rest, parts };
}
