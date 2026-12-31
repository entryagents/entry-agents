import { createHash } from "node:crypto";
import type { Scope, Attempt } from "./ingress-attempt-contract";

/** Dormant self-host release-bound reservation identity. The digest is an
 * equality/integrity check, NOT a secret, a provenance receipt, or evidence
 * that a real Workflow worker is executing the specified deployment. */
const PREFIX = "entry-ingress-release-v1:";
export type IngressReleaseIdentity = Readonly<{
  scope: Scope;
  attemptId: string;
  commandId: string;
  userMessageId: string;
  payloadHash: string;
  mode: Attempt["mode"];
  releaseSha: string;
  deploymentId: string;
}>;
export type IngressReleaseWitness = IngressReleaseIdentity &
  Readonly<{
    version: "release-bound-v1";
    reservationId: string;
  }>;

function bounded(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    new TextEncoder().encode(value).length <= 256
  );
}
export function isReleaseBoundIngressReservation(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Only immutable, exact self-host release routing is represented. No latest,
 * Vercel target, or operator environment fallback can be inferred here. */
export function deriveIngressReleaseWitness(
  identity: IngressReleaseIdentity,
): IngressReleaseWitness | null {
  if (!identity || typeof identity !== "object") return null;
  const {
    scope,
    attemptId,
    commandId,
    userMessageId,
    payloadHash,
    mode,
    releaseSha,
    deploymentId,
  } = identity;
  if (
    !scope ||
    ![
      scope.tenantId,
      scope.sessionId,
      scope.chatId,
      attemptId,
      commandId,
      userMessageId,
    ].every(bounded) ||
    attemptId === commandId ||
    typeof scope.ownershipEpoch !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      scope.ownershipEpoch,
    ) ||
    typeof payloadHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(payloadHash) ||
    (mode !== "new" && mode !== "regenerate") ||
    typeof releaseSha !== "string" ||
    !/^[0-9a-f]{40}$/.test(releaseSha) ||
    releaseSha === "0".repeat(40) ||
    deploymentId !== `entry-${releaseSha}`
  )
    return null;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "entry-ingress-release-v1",
        scope.tenantId,
        scope.sessionId,
        scope.chatId,
        scope.ownershipEpoch,
        attemptId,
        commandId,
        userMessageId,
        payloadHash,
        mode,
        releaseSha,
        deploymentId,
      ]),
      "utf8",
    )
    .digest("hex");
  return {
    scope: {
      tenantId: scope.tenantId,
      sessionId: scope.sessionId,
      chatId: scope.chatId,
      ownershipEpoch: scope.ownershipEpoch,
    },
    attemptId,
    commandId,
    userMessageId,
    payloadHash,
    mode,
    releaseSha,
    deploymentId,
    version: "release-bound-v1",
    reservationId: `${PREFIX}${releaseSha}:${digest}`,
  };
}

/** Validate witness against the exact persisted row under the existing app
 * transaction lock. Does not attest the SDK run/worker or alter provenance. */
export function matchesIngressReleaseWitness(
  witness: IngressReleaseWitness | undefined,
  scope: Scope,
  attempt: Attempt,
  reservationId: string,
): boolean {
  if (
    !witness ||
    witness.version !== "release-bound-v1" ||
    witness.reservationId !== reservationId
  )
    return false;
  const derived = deriveIngressReleaseWitness({
    scope,
    attemptId: attempt.id,
    commandId: attempt.commandId,
    userMessageId: attempt.userMessageId,
    payloadHash: attempt.payloadHash,
    mode: attempt.mode,
    releaseSha: witness.releaseSha,
    deploymentId: witness.deploymentId,
  });
  return (
    derived?.reservationId === reservationId &&
    witness.scope?.tenantId === scope.tenantId &&
    witness.scope?.sessionId === scope.sessionId &&
    witness.scope?.chatId === scope.chatId &&
    witness.scope?.ownershipEpoch === scope.ownershipEpoch &&
    witness.attemptId === attempt.id &&
    witness.commandId === attempt.commandId &&
    witness.userMessageId === attempt.userMessageId &&
    witness.payloadHash === attempt.payloadHash &&
    witness.mode === attempt.mode
  );
}
