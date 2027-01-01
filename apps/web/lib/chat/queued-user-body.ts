import { createHash } from "node:crypto";
import type { WebAgentUIMessage } from "@/app/types";
import {
  existingUserIngressBodyMatches,
  prepareUserIngressBody,
  userIngressBodyMetadata,
} from "./user-ingress-body";

const receiptKey = "queuedUserBodyV1";

type QueueScope = Readonly<{
  userId: string;
  sessionId: string;
  chatId: string;
}>;

/** Server-owned queue materialization evidence, not a release/start permit.
 * The selected queue head is read under the existing chat transaction lock.
 * Only a digest is stored; no raw body or provider credentials are copied. */
export function prepareQueuedUserBody(
  scope: QueueScope,
  message: WebAgentUIMessage,
  modelId: string | null,
  reasoningEffort: string | null,
) {
  const body = prepareUserIngressBody(message);
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "entry-queued-user-body-v1",
        scope.userId,
        scope.sessionId,
        scope.chatId,
        body.id,
        body.digest,
        modelId,
        reasoningEffort,
      ]),
    )
    .digest("hex");
  return { body, receipt: { key: receiptKey, digest } };
}

type QueuedBody = ReturnType<typeof prepareQueuedUserBody>;

export function queuedUserBodyMetadata(prepared: QueuedBody) {
  return { [receiptKey]: prepared.receipt.digest };
}

export function existingQueuedUserBodyMatches(
  row: Parameters<typeof existingUserIngressBodyMatches>[0],
  prepared: QueuedBody,
): boolean {
  // A known direct ingress acknowledgement cannot certify queue origin.
  // Legacy rows without a receipt can confirm retained lossless body only.
  const metadata = row.metadata;
  if (
    metadata &&
    typeof metadata === "object" &&
    Object.keys(userIngressBodyMetadata(prepared.body)).some((key) =>
      Object.hasOwn(metadata, key),
    )
  ) {
    return false;
  }
  return existingUserIngressBodyMatches(row, prepared.body, prepared.receipt);
}
