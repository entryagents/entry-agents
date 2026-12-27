import { createHash } from "node:crypto";
import { z } from "zod";
import {
  imageDimensions,
  isImageQuality,
  quoteImagePair,
} from "./image-catalog";
import type { UserImageModelSettings } from "./image-user-access";

const boundedId = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export const directImageCommandSchema = z
  .object({
    kind: z.literal("image.generate"),
    commandId: boundedId,
    modelId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/),
    size: z.string().refine((value) => imageDimensions(value) !== null),
    quality: z.string().refine(isImageQuality).optional(),
    quoteVersion: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    prompt: z.string().trim().min(1).max(2000),
    quotedCostMicros: z.number().int().min(1).max(100_000_000),
  })
  .strict();
export type DirectImageCommand = z.infer<typeof directImageCommandSchema>;

type DirectImageScope = {
  userId: string;
  sessionId: string;
  chatId: string;
  messageId: string;
};
type DirectImageDecision =
  | {
      allowed: false;
      reason:
        | "paused"
        | "invalid-command"
        | "unavailable"
        | "quote-changed"
        | "size-unavailable";
    }
  | {
      allowed: true;
      effect: "direct-image";
      operationId: string;
      fingerprint: string;
      command: DirectImageCommand;
      requires: [
        "durable-command",
        "plan-admission",
        "owner-hold",
        "verified-artifact",
        "delivery-recovery",
      ];
      noTextInference: true;
      noSandbox: true;
    };

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Pure offline direct-mode contract. Deliberately not a network endpoint,
 * workflow starter or billing permission. There is no direct send UI until
 * the durable hold, command acceptance and delivery-recovery path is wired. */
export function prepareDirectImageCommand(
  scope: DirectImageScope,
  request: unknown,
  settings: UserImageModelSettings,
): DirectImageDecision {
  if (!settings.runtimeEnabled) return { allowed: false, reason: "paused" };
  const parsed = directImageCommandSchema.safeParse(request);
  if (
    !parsed.success ||
    ![scope.userId, scope.sessionId, scope.chatId, scope.messageId].every(
      (id) => typeof id === "string" && id.length > 0 && id.length <= 512,
    )
  )
    return { allowed: false, reason: "invalid-command" };
  const command = parsed.data;
  // An explicit direct-generation model is never silently replaced with the
  // user's preference or the platform default after a quote is shown.
  const model =
    settings.catalogAvailable &&
    settings.configured &&
    settings.resolvedModelId === command.modelId &&
    settings.eligibleModels.find((entry) => entry.id === command.modelId);
  if (!model) return { allowed: false, reason: "unavailable" };
  const quote = quoteImagePair(model, command.size, command.quality);
  if (!quote) return { allowed: false, reason: "size-unavailable" };
  if (
    quote.quoteVersion !== command.quoteVersion ||
    quote.costMicros !== command.quotedCostMicros ||
    (quote.quoteVersion !== undefined && command.quality !== quote.quality)
  )
    return { allowed: false, reason: "quote-changed" };
  return {
    allowed: true,
    effect: "direct-image",
    operationId: hash([
      "entry-direct-image-v1",
      scope.userId,
      scope.sessionId,
      scope.chatId,
      scope.messageId,
      command.commandId,
    ]),
    fingerprint: hash([
      "entry-direct-image-input-v1",
      command.modelId,
      command.size,
      command.quality ?? null,
      command.quoteVersion ?? null,
      command.prompt,
      command.quotedCostMicros,
    ]),
    command,
    requires: [
      "durable-command",
      "plan-admission",
      "owner-hold",
      "verified-artifact",
      "delivery-recovery",
    ],
    noTextInference: true,
    noSandbox: true,
  };
}
