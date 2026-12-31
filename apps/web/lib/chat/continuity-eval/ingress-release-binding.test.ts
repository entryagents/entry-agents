import { expect, test } from "bun:test";
import {
  deriveIngressReleaseWitness,
  isReleaseBoundIngressReservation,
  matchesIngressReleaseWitness,
  type IngressReleaseIdentity,
} from "./ingress-release-binding";
import type { Attempt } from "./ingress-attempt-contract";
const identity: IngressReleaseIdentity = {
  scope: {
    tenantId: "tenant",
    sessionId: "session",
    chatId: "chat",
    ownershipEpoch: "12345678-1234-1234-1234-123456789abc",
  },
  attemptId: "attempt",
  commandId: "command",
  userMessageId: "message",
  payloadHash: "a".repeat(64),
  mode: "new",
  releaseSha: "1".repeat(40),
  deploymentId: `entry-${"1".repeat(40)}`,
};
const witness = deriveIngressReleaseWitness(identity)!;
const attempt: Attempt = {
  id: identity.attemptId,
  commandId: identity.commandId,
  userMessageId: identity.userMessageId,
  payloadHash: identity.payloadHash,
  mode: identity.mode,
  scope: identity.scope,
  status: "dispatching",
  reservationId: witness.reservationId,
  protocol: { kind: "unverified" },
  dispatchCount: 1,
  hookRecoveryInvalidated: false,
  runId: null,
  gateId: null,
  prepared: true,
};
test("release-bound reservation is deterministic, bounded and distinct from legacy", () => {
  expect(witness).not.toBeNull();
  expect(witness.reservationId).toBe(
    deriveIngressReleaseWitness(identity)!.reservationId,
  );
  expect(witness.reservationId.length).toBeLessThanOrEqual(256);
  expect(isReleaseBoundIngressReservation(witness.reservationId)).toBe(true);
  expect(isReleaseBoundIngressReservation("reservation-legacy")).toBe(false);
  expect(
    matchesIngressReleaseWitness(
      witness,
      identity.scope,
      attempt,
      witness.reservationId,
    ),
  ).toBe(true);
});
test("release target is exact immutable self-host SHA, never latest or missing", () => {
  for (const bad of [
    { releaseSha: "0".repeat(40) },
    { releaseSha: "latest" },
    { deploymentId: "latest" },
    { deploymentId: `entry-${"2".repeat(40)}` },
    { deploymentId: "" },
  ])
    expect(deriveIngressReleaseWitness({ ...identity, ...bad })).toBeNull();
});
test("same reservation cannot be used with changed scope, epoch, attempt, payload or release", () => {
  const variants = [
    { ...witness, scope: { ...identity.scope, tenantId: "other" } },
    { ...witness, scope: { ...identity.scope, sessionId: "other" } },
    { ...witness, scope: { ...identity.scope, chatId: "other" } },
    {
      ...witness,
      scope: {
        ...identity.scope,
        ownershipEpoch: "22345678-1234-1234-1234-123456789abc",
      },
    },
    { ...witness, attemptId: "other" },
    { ...witness, commandId: "other" },
    { ...witness, userMessageId: "other" },
    { ...witness, payloadHash: "b".repeat(64) },
    { ...witness, mode: "regenerate" as const },
    {
      ...witness,
      releaseSha: "2".repeat(40),
      deploymentId: `entry-${"2".repeat(40)}`,
    },
  ];
  for (const changed of variants)
    expect(
      matchesIngressReleaseWitness(
        changed,
        identity.scope,
        attempt,
        witness.reservationId,
      ),
    ).toBe(false);
  expect(
    matchesIngressReleaseWitness(
      undefined,
      identity.scope,
      attempt,
      witness.reservationId,
    ),
  ).toBe(false);
  expect(
    matchesIngressReleaseWitness(
      witness,
      identity.scope,
      attempt,
      "reservation-legacy",
    ),
  ).toBe(false);
});
