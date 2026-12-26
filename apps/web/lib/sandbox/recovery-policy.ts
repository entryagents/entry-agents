/**
 * Pure policy prototype. Facts must come from authoritative, fenced reads;
 * a caller cannot turn a guess into proof by setting a boolean. This module
 * neither creates a recovery workflow nor performs provider/archive IO.
 */
type ProvenOrg =
  | { kind: "personal" }
  | { kind: "organization"; digest: string };
type ProviderIdentity = {
  endpoint: string | null;
  zone: string | null;
  accountDigest: string | null;
  organization: ProvenOrg | null;
};
type ArchiveIdentity = {
  pointerDigest: string;
  sourceMachineDigest: string;
  workspaceDigest: string;
  writeId: string;
  sha256: string;
  bytes: number;
};
type CandidateIdentity = {
  id: string;
  name: string;
  vcpus: number;
  memoryBytes: number;
  isolated: boolean;
};

export type RecoveryPolicyFacts = {
  receipt: {
    version: 1 | null;
    phase: "reserved" | "dispatching" | "candidate-returned";
    id: string;
    token: string;
    userId: string;
    sessionId: string;
    workspaceDigest: string;
    lifecycleVersion: number;
    runtimeHandle: string | null;
    originRunId: string | null;
    candidate: CandidateIdentity | null;
    candidateDirectCreateVerified: boolean;
    provider: ProviderIdentity;
    archive: ArchiveIdentity | null;
  };
  current: {
    receiptId: string;
    token: string;
    userId: string;
    sessionId: string;
    status: "reserved" | "uncertain" | "waiting";
    workspaceDigest: string;
    lifecycleVersion: number;
    runtimeHandle: string | null;
    archivedOrMigrating: boolean;
    activeChatOrCommand: boolean;
    candidateEverPublished: boolean;
    aliasExists: boolean;
    entitlementVerified: boolean;
    recoveryClaimVerified: boolean;
  };
  origin: {
    runId: string;
    status: "completed" | "failed" | "cancelled" | "running" | "unknown";
    terminalReceiptVerified: boolean;
    providerSideEffectsSettled: boolean;
    workspaceSideEffectsSettled: boolean;
  };
  provider: {
    identity: ProviderIdentity;
    directIdLookupVerified: boolean;
    sameNameLookupVerified: boolean;
    candidate: CandidateIdentity | null;
  };
  source: {
    archive: ArchiveIdentity | null;
    immutableCreateOnceVerified: boolean;
    sourceOwnershipVerified: boolean;
    contentShaAndSizeVerified: boolean;
  };
  staging:
    | { state: "not-started" }
    | { state: "unknown" | "failed" | "in-progress" }
    | {
        state: "verified";
        candidateId: string;
        archivePointerDigest: string;
        sha256: string;
        bytes: number;
        pathsValidated: boolean;
        priorWorkspaceRetained: boolean;
      };
};

export type RecoveryDenialReason =
  | "legacy-or-missing-receipt"
  | "candidate-id-unavailable-provider-settlement-required"
  | "candidate-direct-create-unverified"
  | "receipt-token-or-owner-mismatch"
  | "not-uncertain"
  | "origin-workflow-unverified-or-active"
  | "provider-side-effects-unsettled"
  | "workspace-side-effects-unsettled"
  | "workspace-identity-changed"
  | "workspace-archived-or-migrating"
  | "recovery-claim-unverified"
  | "provider-scope-incomplete"
  | "provider-scope-changed"
  | "candidate-lookup-unverified"
  | "candidate-identity-mismatch"
  | "candidate-resources-mismatch"
  | "candidate-isolation-unverified"
  | "candidate-alias-exists-or-unknown"
  | "workspace-writer-active-or-unknown"
  | "candidate-published-or-unknown"
  | "entitlement-unverified"
  | "source-archive-identity-incomplete"
  | "source-archive-identity-mismatch"
  | "source-archive-unverified"
  | "staging-state-unverified"
  | "staging-proof-mismatch";

export type RecoveryPolicyDecision =
  | { status: "denied"; reason: RecoveryDenialReason }
  | {
      status: "eligible-known-candidate";
      /** Only staging on this exact existing candidate is eligible. */
      action: "stage-exact-existing-candidate";
      candidateId: string;
      candidateName: string;
      stagingDisposition: "start-staging" | "reuse-verified-staging";
    };

function deny(reason: RecoveryDenialReason): RecoveryPolicyDecision {
  return { status: "denied", reason };
}
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function completeProvider(value: ProviderIdentity | null | undefined): boolean {
  if (
    !value ||
    !nonempty(value.endpoint) ||
    !nonempty(value.zone) ||
    !digest(value.accountDigest) ||
    !value.organization
  )
    return false;
  try {
    const url = new URL(value.endpoint);
    if (
      url.protocol !== "https:" ||
      url.origin !== value.endpoint ||
      !/^[a-z0-9.-]+$/i.test(value.zone)
    )
      return false;
  } catch {
    return false;
  }
  return (
    value.organization.kind === "personal" ||
    (value.organization.kind === "organization" &&
      digest(value.organization.digest))
  );
}
function sameProvider(a: ProviderIdentity, b: ProviderIdentity): boolean {
  return (
    a.endpoint === b.endpoint &&
    a.zone === b.zone &&
    a.accountDigest === b.accountDigest &&
    a.organization?.kind === b.organization?.kind &&
    (a.organization?.kind !== "organization" ||
      (b.organization?.kind === "organization" &&
        a.organization.digest === b.organization.digest))
  );
}
function completeArchive(
  value: ArchiveIdentity | null | undefined,
): value is ArchiveIdentity {
  return Boolean(
    value &&
    digest(value.pointerDigest) &&
    digest(value.sourceMachineDigest) &&
    digest(value.workspaceDigest) &&
    nonempty(value.writeId) &&
    digest(value.sha256) &&
    positive(value.bytes),
  );
}
function sameArchive(a: ArchiveIdentity, b: ArchiveIdentity): boolean {
  return (
    a.pointerDigest === b.pointerDigest &&
    a.sourceMachineDigest === b.sourceMachineDigest &&
    a.workspaceDigest === b.workspaceDigest &&
    a.writeId === b.writeId &&
    a.sha256 === b.sha256 &&
    a.bytes === b.bytes
  );
}

/** This is a prerequisite check ONLY: even fully verified staging returns
 * the same staging-only result, never permission to publish, allocate,
 * release or delete. Unrecognized/missing evidence is denied. */
export function assessKnownCandidateRecovery(
  facts: RecoveryPolicyFacts,
): RecoveryPolicyDecision {
  const receipt = facts?.receipt;
  if (!receipt || receipt.version !== 1)
    return deny("legacy-or-missing-receipt");
  const candidate = receipt.candidate;
  if (receipt.phase !== "candidate-returned" || !nonempty(candidate?.id))
    return deny("candidate-id-unavailable-provider-settlement-required");
  if (receipt.candidateDirectCreateVerified !== true)
    return deny("candidate-direct-create-unverified");
  const current = facts.current;
  if (
    !current ||
    !nonempty(receipt.id) ||
    !nonempty(receipt.token) ||
    !nonempty(receipt.userId) ||
    !nonempty(receipt.sessionId) ||
    current.receiptId !== receipt.id ||
    current.token !== receipt.token ||
    current.userId !== receipt.userId ||
    current.sessionId !== receipt.sessionId
  )
    return deny("receipt-token-or-owner-mismatch");
  if (current.status !== "uncertain") return deny("not-uncertain");
  const origin = facts.origin;
  if (
    !origin ||
    !nonempty(receipt.originRunId) ||
    origin.runId !== receipt.originRunId ||
    !["completed", "failed", "cancelled"].includes(origin.status) ||
    origin.terminalReceiptVerified !== true
  )
    return deny("origin-workflow-unverified-or-active");
  if (origin.providerSideEffectsSettled !== true)
    return deny("provider-side-effects-unsettled");
  if (origin.workspaceSideEffectsSettled !== true)
    return deny("workspace-side-effects-unsettled");
  if (
    !digest(receipt.workspaceDigest) ||
    current.workspaceDigest !== receipt.workspaceDigest ||
    !Number.isSafeInteger(receipt.lifecycleVersion) ||
    receipt.lifecycleVersion < 0 ||
    current.lifecycleVersion !== receipt.lifecycleVersion ||
    current.runtimeHandle !== receipt.runtimeHandle ||
    (receipt.runtimeHandle !== null && !nonempty(receipt.runtimeHandle))
  )
    return deny("workspace-identity-changed");
  if (current.archivedOrMigrating !== false)
    return deny("workspace-archived-or-migrating");
  if (current.recoveryClaimVerified !== true)
    return deny("recovery-claim-unverified");
  const provider = facts.provider;
  if (
    !completeProvider(receipt.provider) ||
    !completeProvider(provider?.identity)
  )
    return deny("provider-scope-incomplete");
  if (!sameProvider(receipt.provider, provider.identity))
    return deny("provider-scope-changed");
  if (
    provider.directIdLookupVerified !== true ||
    provider.sameNameLookupVerified !== true
  )
    return deny("candidate-lookup-unverified");
  const observed = provider.candidate;
  if (
    !observed ||
    !nonempty(candidate.name) ||
    observed.id !== candidate.id ||
    observed.name !== candidate.name
  )
    return deny("candidate-identity-mismatch");
  if (
    !positive(candidate.vcpus) ||
    !positive(candidate.memoryBytes) ||
    observed.vcpus !== candidate.vcpus ||
    observed.memoryBytes !== candidate.memoryBytes
  )
    return deny("candidate-resources-mismatch");
  if (candidate.isolated !== true || observed.isolated !== true)
    return deny("candidate-isolation-unverified");
  if (current.aliasExists !== false)
    return deny("candidate-alias-exists-or-unknown");
  if (current.activeChatOrCommand !== false)
    return deny("workspace-writer-active-or-unknown");
  if (
    current.candidateEverPublished !== false ||
    current.runtimeHandle === candidate.id ||
    current.runtimeHandle === `boxd:${candidate.id}`
  )
    return deny("candidate-published-or-unknown");
  if (current.entitlementVerified !== true)
    return deny("entitlement-unverified");
  const source = facts.source;
  if (!completeArchive(receipt.archive) || !completeArchive(source?.archive))
    return deny("source-archive-identity-incomplete");
  if (
    !sameArchive(receipt.archive, source.archive) ||
    receipt.archive.workspaceDigest !== receipt.workspaceDigest
  )
    return deny("source-archive-identity-mismatch");
  if (
    source.immutableCreateOnceVerified !== true ||
    source.sourceOwnershipVerified !== true ||
    source.contentShaAndSizeVerified !== true
  )
    return deny("source-archive-unverified");
  const staging = facts.staging;
  if (
    !staging ||
    (staging.state !== "not-started" && staging.state !== "verified")
  )
    return deny("staging-state-unverified");
  if (
    staging.state === "verified" &&
    (staging.candidateId !== candidate.id ||
      staging.archivePointerDigest !== receipt.archive.pointerDigest ||
      staging.sha256 !== receipt.archive.sha256 ||
      staging.bytes !== receipt.archive.bytes ||
      staging.pathsValidated !== true ||
      staging.priorWorkspaceRetained !== true)
  )
    return deny("staging-proof-mismatch");

  return {
    status: "eligible-known-candidate",
    action: "stage-exact-existing-candidate",
    candidateId: candidate.id,
    candidateName: candidate.name,
    stagingDisposition:
      staging.state === "verified" ? "reuse-verified-staging" : "start-staging",
  };
}
