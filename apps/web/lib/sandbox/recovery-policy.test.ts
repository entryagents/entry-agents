import { expect, test } from "bun:test";
import {
  assessKnownCandidateRecovery,
  type RecoveryDenialReason,
  type RecoveryPolicyFacts,
} from "./recovery-policy";

function facts(): RecoveryPolicyFacts {
  const workspaceDigest = "a".repeat(64);
  const provider = {
    endpoint: "https://fixture.invalid:9443",
    zone: "fixture.invalid",
    accountDigest: "b".repeat(64),
    organization: { kind: "organization" as const, digest: "c".repeat(64) },
  };
  const archive = {
    pointerDigest: "d".repeat(64),
    sourceMachineDigest: "e".repeat(64),
    workspaceDigest,
    writeId: "synthetic-write-id",
    sha256: "f".repeat(64),
    bytes: 4096,
  };
  const candidate = {
    id: "synthetic-id",
    name: "entry-synthetic",
    vcpus: 2,
    memoryBytes: 8 * 1024 ** 3,
    isolated: true,
  };
  return {
    receipt: {
      version: 1,
      phase: "candidate-returned",
      id: "synthetic-receipt",
      token: "synthetic-token",
      userId: "synthetic-user",
      sessionId: "synthetic-session",
      workspaceDigest,
      lifecycleVersion: 7,
      runtimeHandle: null,
      originRunId: "synthetic-origin",
      candidate: { ...candidate },
      candidateDirectCreateVerified: true,
      provider: structuredClone(provider),
      archive: { ...archive },
    },
    current: {
      receiptId: "synthetic-receipt",
      token: "synthetic-token",
      userId: "synthetic-user",
      sessionId: "synthetic-session",
      status: "uncertain",
      workspaceDigest,
      lifecycleVersion: 7,
      runtimeHandle: null,
      archivedOrMigrating: false,
      activeChatOrCommand: false,
      candidateEverPublished: false,
      aliasExists: false,
      entitlementVerified: true,
      recoveryClaimVerified: true,
    },
    origin: {
      runId: "synthetic-origin",
      status: "failed",
      terminalReceiptVerified: true,
      providerSideEffectsSettled: true,
      workspaceSideEffectsSettled: true,
    },
    provider: {
      identity: structuredClone(provider),
      directIdLookupVerified: true,
      sameNameLookupVerified: true,
      candidate: { ...candidate },
    },
    source: {
      archive: { ...archive },
      immutableCreateOnceVerified: true,
      sourceOwnershipVerified: true,
      contentShaAndSizeVerified: true,
    },
    staging: { state: "not-started" },
  };
}

type Fault = [RecoveryDenialReason, (input: RecoveryPolicyFacts) => void];
const faults: Fault[] = [
  [
    "legacy-or-missing-receipt",
    (f) => {
      f.receipt.version = null;
    },
  ],
  [
    "candidate-id-unavailable-provider-settlement-required",
    (f) => {
      f.receipt.candidate = null;
    },
  ],
  [
    "candidate-direct-create-unverified",
    (f) => {
      f.receipt.candidateDirectCreateVerified = false;
    },
  ],
  [
    "receipt-token-or-owner-mismatch",
    (f) => {
      f.current.token = "successor";
    },
  ],
  [
    "not-uncertain",
    (f) => {
      f.current.status = "reserved";
    },
  ],
  [
    "origin-workflow-unverified-or-active",
    (f) => {
      f.origin.status = "running";
    },
  ],
  [
    "provider-side-effects-unsettled",
    (f) => {
      f.origin.providerSideEffectsSettled = false;
    },
  ],
  [
    "workspace-side-effects-unsettled",
    (f) => {
      f.origin.workspaceSideEffectsSettled = false;
    },
  ],
  [
    "workspace-identity-changed",
    (f) => {
      f.current.workspaceDigest = "0".repeat(64);
    },
  ],
  [
    "workspace-archived-or-migrating",
    (f) => {
      f.current.archivedOrMigrating = true;
    },
  ],
  [
    "recovery-claim-unverified",
    (f) => {
      f.current.recoveryClaimVerified = false;
    },
  ],
  [
    "provider-scope-incomplete",
    (f) => {
      f.receipt.provider.organization = null;
    },
  ],
  [
    "provider-scope-changed",
    (f) => {
      f.provider.identity.zone = "different.invalid";
    },
  ],
  [
    "candidate-lookup-unverified",
    (f) => {
      f.provider.sameNameLookupVerified = false;
    },
  ],
  [
    "candidate-identity-mismatch",
    (f) => {
      f.provider.candidate!.id = "other";
    },
  ],
  [
    "candidate-resources-mismatch",
    (f) => {
      f.provider.candidate!.vcpus = 4;
    },
  ],
  [
    "candidate-isolation-unverified",
    (f) => {
      f.provider.candidate!.isolated = false;
    },
  ],
  [
    "candidate-alias-exists-or-unknown",
    (f) => {
      f.current.aliasExists = true;
    },
  ],
  [
    "workspace-writer-active-or-unknown",
    (f) => {
      f.current.activeChatOrCommand = true;
    },
  ],
  [
    "candidate-published-or-unknown",
    (f) => {
      f.current.candidateEverPublished = true;
    },
  ],
  [
    "entitlement-unverified",
    (f) => {
      f.current.entitlementVerified = false;
    },
  ],
  [
    "source-archive-identity-incomplete",
    (f) => {
      f.source.archive = null;
    },
  ],
  [
    "source-archive-identity-mismatch",
    (f) => {
      f.source.archive!.writeId = "other-write";
    },
  ],
  [
    "source-archive-unverified",
    (f) => {
      f.source.contentShaAndSizeVerified = false;
    },
  ],
  [
    "staging-state-unverified",
    (f) => {
      f.staging = { state: "in-progress" };
    },
  ],
  [
    "staging-proof-mismatch",
    (f) => {
      f.staging = {
        state: "verified",
        candidateId: "other",
        archivePointerDigest: "d".repeat(64),
        sha256: "f".repeat(64),
        bytes: 4096,
        pathsValidated: true,
        priorWorkspaceRetained: true,
      };
    },
  ],
];

test("all independent denial reasons are distinguishable", () => {
  for (const [reason, apply] of faults) {
    const input = facts();
    apply(input);
    expect(assessKnownCandidateRecovery(input)).toEqual({
      status: "denied",
      reason,
    });
  }
});

test("4,096 deterministic synthetic fault combinations: only all-proven case eligible", () => {
  // Spread faults across the entire lifecycle, not just candidate fields.
  const axes = [
    faults[1]!,
    faults[3]!,
    faults[5]!,
    faults[6]!,
    faults[7]!,
    faults[8]!,
    faults[11]!,
    faults[14]!,
    faults[17]!,
    faults[19]!,
    faults[22]!,
    faults[24]!,
  ];
  let denied = 0,
    eligible = 0;
  for (let mask = 0; mask < 2 ** axes.length; mask++) {
    const input = facts();
    const active = axes.filter((_, i) => (mask & (1 << i)) !== 0);
    for (const [, apply] of active) apply(input);
    const result = assessKnownCandidateRecovery(input);
    if (result.status === "eligible-known-candidate") {
      eligible++;
      expect(mask).toBe(0);
      expect(result).toEqual({
        status: "eligible-known-candidate",
        action: "stage-exact-existing-candidate",
        candidateId: "synthetic-id",
        candidateName: "entry-synthetic",
        stagingDisposition: "start-staging",
      });
    } else {
      denied++;
      expect(result.reason).toBe(active[0]![0]);
    }
  }
  expect(eligible).toBe(1);
  expect(denied).toBe(4095);
});

test("origin terminal alone does not settle provider or workspace side effects", () => {
  const input = facts();
  input.origin.status = "completed";
  input.origin.providerSideEffectsSettled = false;
  expect(assessKnownCandidateRecovery(input)).toEqual({
    status: "denied",
    reason: "provider-side-effects-unsettled",
  });
  input.origin.providerSideEffectsSettled = true;
  input.origin.workspaceSideEffectsSettled = false;
  expect(assessKnownCandidateRecovery(input)).toEqual({
    status: "denied",
    reason: "workspace-side-effects-unsettled",
  });
});
test("no candidate ID remains denied despite all other synthetic settlement facts", () => {
  const input = facts();
  input.receipt.phase = "dispatching";
  input.receipt.candidate = null;
  expect(assessKnownCandidateRecovery(input)).toEqual({
    status: "denied",
    reason: "candidate-id-unavailable-provider-settlement-required",
  });
});
test("verified stage is reused, never permission to publish or allocate", () => {
  const input = facts();
  input.staging = {
    state: "verified",
    candidateId: input.receipt.candidate!.id,
    archivePointerDigest: input.receipt.archive!.pointerDigest,
    sha256: input.receipt.archive!.sha256,
    bytes: input.receipt.archive!.bytes,
    pathsValidated: true,
    priorWorkspaceRetained: true,
  };
  expect(assessKnownCandidateRecovery(input)).toEqual({
    status: "eligible-known-candidate",
    action: "stage-exact-existing-candidate",
    candidateId: "synthetic-id",
    candidateName: "entry-synthetic",
    stagingDisposition: "reuse-verified-staging",
  });
  input.staging.priorWorkspaceRetained = false;
  expect(assessKnownCandidateRecovery(input)).toEqual({
    status: "denied",
    reason: "staging-proof-mismatch",
  });
});
test("region, provider principal, organization, endpoint and immutable archive differ independently", () => {
  const changes: Array<(f: RecoveryPolicyFacts) => void> = [
    (f) => {
      f.provider.identity.endpoint = "https://other.invalid";
    },
    (f) => {
      f.provider.identity.zone = "other.invalid";
    },
    (f) => {
      f.provider.identity.accountDigest = "1".repeat(64);
    },
    (f) => {
      f.provider.identity.organization = { kind: "personal" };
    },
    (f) => {
      f.provider.identity.organization = {
        kind: "organization",
        digest: "1".repeat(64),
      };
    },
  ];
  for (const change of changes) {
    const input = facts();
    change(input);
    expect(assessKnownCandidateRecovery(input)).toEqual({
      status: "denied",
      reason: "provider-scope-changed",
    });
  }
  for (const field of [
    "sha256",
    "sourceMachineDigest",
    "pointerDigest",
    "workspaceDigest",
  ] as const) {
    const input = facts();
    input.source.archive![field] = "1".repeat(64);
    expect(assessKnownCandidateRecovery(input)).toEqual({
      status: "denied",
      reason: "source-archive-identity-mismatch",
    });
  }
});
test("omitted positive or negative proof fails closed", () => {
  const input = facts();
  Reflect.deleteProperty(input.current, "aliasExists");
  expect(assessKnownCandidateRecovery(input)).toEqual({
    status: "denied",
    reason: "candidate-alias-exists-or-unknown",
  });
  const noWriterProof = facts();
  Reflect.deleteProperty(noWriterProof.current, "activeChatOrCommand");
  expect(assessKnownCandidateRecovery(noWriterProof)).toEqual({
    status: "denied",
    reason: "workspace-writer-active-or-unknown",
  });
  const noPublishProof = facts();
  Reflect.deleteProperty(noPublishProof.current, "candidateEverPublished");
  expect(assessKnownCandidateRecovery(noPublishProof)).toEqual({
    status: "denied",
    reason: "candidate-published-or-unknown",
  });
});
