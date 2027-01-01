import { createHash } from "node:crypto";
import type { WebAgentUIMessage } from "@/app/types";
import { sanitizeMessageForDatabase } from "./sanitize-db-message";

const receiptKey = "directIngressUserBodyV1";

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) {
      throw new Error("Invalid message number");
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(
      Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

function exactTextParts(parts: WebAgentUIMessage["parts"]): unknown {
  return parts.filter((part) => part.type === "text");
}

function hasInvalidUserNotice(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    return false;
  const flag = (metadata as Record<string, unknown>).isCompactionNotice;
  return flag !== undefined && flag !== false;
}

export type UserIngressBody = {
  id: string;
  sanitized: WebAgentUIMessage;
  digest: string;
  lossless: boolean;
};

/** Hash only the actual UI message parts used to form model input, with
 * stable property ordering and ordered arrays. The row's separate metadata
 * column is server-generated; never trust an envelope/client hash. */
export function prepareUserIngressBody(
  message: WebAgentUIMessage,
): UserIngressBody {
  if (
    message.role !== "user" ||
    !message.id ||
    !Array.isArray(message.parts) ||
    hasInvalidUserNotice(message.metadata)
  )
    throw new Error("Invalid user message");
  const sanitized = sanitizeMessageForDatabase(message);
  // Media sanitization intentionally omits selected large binary fields.
  // Never accept a textual change (including /plan command classification)
  // between the model input and the persisted user row.
  if (
    sanitized.id !== message.id ||
    sanitized.role !== message.role ||
    hasInvalidUserNotice(sanitized.metadata) ||
    canonical(exactTextParts(sanitized.parts)) !==
      canonical(exactTextParts(message.parts))
  ) {
    throw new Error("User message could not be persisted exactly");
  }
  const raw = canonical(message.parts);
  return {
    id: message.id,
    sanitized,
    digest: createHash("sha256")
      .update("entry-direct-user-body-v1\0")
      .update(canonical([message.id, message.role]))
      .update("\0")
      .update(raw)
      .digest("hex"),
    lossless: raw === canonical(sanitized.parts),
  };
}

export function userIngressBodyMetadata(body: UserIngressBody) {
  return { [receiptKey]: body.digest };
}

export function existingUserIngressBodyMatches(
  row: { id: string; role: string; parts: unknown; metadata?: unknown },
  body: UserIngressBody,
  receipt?: Readonly<{ key: string; digest: string }>,
): boolean {
  const expected = receipt ?? { key: receiptKey, digest: body.digest };
  if (
    row.id !== body.id ||
    row.role !== "user" ||
    hasInvalidUserNotice(row.metadata)
  )
    return false;
  const envelope =
    row.parts && typeof row.parts === "object" && !Array.isArray(row.parts)
      ? (row.parts as Record<string, unknown>)
      : undefined;
  if (
    envelope &&
    (hasInvalidUserNotice(envelope.metadata) ||
      (envelope.id !== undefined && envelope.id !== row.id) ||
      (envelope.role !== undefined && envelope.role !== row.role))
  )
    return false;
  const parts = Array.isArray(row.parts) ? row.parts : envelope?.parts;
  if (!Array.isArray(parts)) return false;
  try {
    if (canonical(parts) !== canonical(body.sanitized.parts)) return false;
    const metadata = row.metadata;
    if (
      metadata &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      Object.hasOwn(metadata, expected.key)
    ) {
      return (
        (metadata as Record<string, unknown>)[expected.key] === expected.digest
      );
    }
    // Legacy rows have no authoritative raw-body receipt. They may confirm
    // exact retained parts only, never a lossy placeholder equivalence.
    return body.lossless;
  } catch {
    return false;
  }
}
