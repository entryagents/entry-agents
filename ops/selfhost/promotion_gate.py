"""Offline decision contract for a separately trusted release controller.

Consumes controller evidence, performs no IO, and cannot promote a release.
Even a positive decision is NOT a capability/token authorizing a host switch.
The controller must atomically re-read all conditions under its durable
release lock and verify their provenance before executing any switch.
"""
from dataclasses import dataclass, fields
from typing import Literal
import re

SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
IDENTITY = re.compile(r"[A-Za-z0-9_.:-]{1,128}")


@dataclass(frozen=True, slots=True)
class PromotionIntent:
    attempt_id: str
    target_sha: str
    serving_sha: str
    artifact_digest: str
    # Trusted policy verifies issuer, scope and signature; a checksum alone
    # cannot authenticate a release intent.
    verified_controller_intent: bool


@dataclass(frozen=True, slots=True)
class MainEvidence:
    sha: str
    authoritative: bool


@dataclass(frozen=True, slots=True)
class CheckEvidence:
    sha: str
    # Set by the trusted policy evaluator after checking the complete
    # required check set for this exact commit (not just one green check).
    verified_required_checks: bool


@dataclass(frozen=True, slots=True)
class CandidateEvidence:
    attempt_id: str
    sha: str
    artifact_digest: str
    # Trusted verifier checked the same sealed bytes now staged.
    sealed_artifact_verified: bool
    runtime_identity_verified: bool
    candidate_health_verified: bool
    migration_compatible_or_authorized: bool
    rollback_retained: bool


@dataclass(frozen=True, slots=True)
class FenceEvidence:
    attempt_id: str
    serving_sha: str
    # True only under a held exclusive controller generation/fence.
    generation: str
    exclusive_release_lock_held: bool
    admission_closed: bool
    old_workers_quiesced: bool
    durable_state_retained: bool
    active_user_runs: int | None
    unresolved_admission_claims: int | None


@dataclass(frozen=True, slots=True)
class PromotionDecision:
    status: Literal["refused", "ready-for-atomic-revalidation"]
    blockers: tuple[str, ...]


def matches(pattern: re.Pattern[str], value: object) -> bool:
    return type(value) is str and pattern.fullmatch(value) is not None


def known_zero(value: object) -> bool:
    # bool is a subclass of int; false is not authoritative telemetry.
    return type(value) is int and value == 0


def exact_evidence_shape(value: object, expected: type) -> bool:
    # The future controller must authenticate and construct these exact values;
    # accepting a duck-typed object or mapping would conflate parsing with trust.
    # Slots disallow unexpected fields, and the attribute check also refuses a
    # partially constructed instance without evaluating any foreign accessor.
    return type(value) is expected and all(
        hasattr(value, field.name) for field in fields(expected)
    )


def assess_promotion(
    intent: PromotionIntent | None,
    main: MainEvidence | None,
    checks: CheckEvidence | None,
    candidate: CandidateEvidence | None,
    fence: FenceEvidence | None,
) -> PromotionDecision:
    """Reject absent, uncertain, mismatched or negative observations.

    Evidence freshness and authenticity are the controller adapter's duty;
    replayed booleans are not evidence. The explicit fence generation and
    attempt identity allow the controller to perform a single compare-and-
    switch transaction rather than trusting this result across a race.
    """
    blockers: list[str] = []
    evidence_shapes = (
        (intent, PromotionIntent, "invalid-intent-shape"),
        (main, MainEvidence, "invalid-main-evidence-shape"),
        (checks, CheckEvidence, "invalid-check-evidence-shape"),
        (candidate, CandidateEvidence, "invalid-candidate-evidence-shape"),
        (fence, FenceEvidence, "invalid-fence-evidence-shape"),
    )
    for value, expected, blocker in evidence_shapes:
        # Optional evidence absence is reported by its existing gate below.
        if value is None and expected is not PromotionIntent:
            continue
        if not exact_evidence_shape(value, expected):
            blockers.append(blocker)
    if blockers:
        return PromotionDecision("refused", tuple(blockers))
    # The intent shape is now guaranteed exact, not a truthy override.
    assert intent is not None

    if not (
        matches(IDENTITY, intent.attempt_id)
        and matches(SHA, intent.target_sha)
        and intent.target_sha != "0" * 40
        and matches(SHA, intent.serving_sha)
        and intent.serving_sha != "0" * 40
        and matches(DIGEST, intent.artifact_digest)
    ):
        blockers.append("invalid-intent-identity")
    if intent.verified_controller_intent is not True:
        blockers.append("unverified-controller-intent")
    if (
        matches(SHA, intent.target_sha)
        and matches(SHA, intent.serving_sha)
        and intent.target_sha == intent.serving_sha
    ):
        blockers.append("target-already-serving")

    if (
        main is None
        or main.authoritative is not True
        or not matches(SHA, main.sha)
        or not matches(SHA, intent.target_sha)
        or main.sha != intent.target_sha
    ):
        blockers.append("main-unverified-or-superseded")
    if (
        checks is None
        or not matches(SHA, checks.sha)
        or not matches(SHA, intent.target_sha)
        or checks.sha != intent.target_sha
        or checks.verified_required_checks is not True
    ):
        blockers.append("required-checks-unverified")

    if candidate is None:
        blockers.append("candidate-missing")
    else:
        if (
            not matches(IDENTITY, candidate.attempt_id)
            or not matches(IDENTITY, intent.attempt_id)
            or candidate.attempt_id != intent.attempt_id
            or not matches(SHA, candidate.sha)
            or not matches(SHA, intent.target_sha)
            or candidate.sha != intent.target_sha
            or not matches(DIGEST, candidate.artifact_digest)
            or not matches(DIGEST, intent.artifact_digest)
            or candidate.artifact_digest != intent.artifact_digest
        ):
            blockers.append("candidate-identity-mismatch")
        if candidate.sealed_artifact_verified is not True:
            blockers.append("sealed-artifact-unverified")
        if candidate.runtime_identity_verified is not True:
            blockers.append("candidate-runtime-unverified")
        if candidate.candidate_health_verified is not True:
            blockers.append("candidate-health-unverified")
        if candidate.migration_compatible_or_authorized is not True:
            blockers.append("migration-unverified")
        if candidate.rollback_retained is not True:
            blockers.append("rollback-unverified")

    if fence is None:
        blockers.append("admission-fence-missing")
    else:
        if (
            not matches(IDENTITY, fence.attempt_id)
            or not matches(IDENTITY, intent.attempt_id)
            or fence.attempt_id != intent.attempt_id
            or not matches(SHA, fence.serving_sha)
            or not matches(SHA, intent.serving_sha)
            or fence.serving_sha != intent.serving_sha
            or not matches(IDENTITY, fence.generation)
        ):
            blockers.append("admission-fence-identity-mismatch")
        if fence.exclusive_release_lock_held is not True:
            blockers.append("release-lock-unverified")
        if fence.admission_closed is not True:
            blockers.append("admission-not-closed")
        if fence.old_workers_quiesced is not True:
            blockers.append("old-workers-not-quiesced")
        if fence.durable_state_retained is not True:
            blockers.append("durable-state-unverified")
        if not known_zero(fence.active_user_runs):
            blockers.append("active-user-runs-or-unknown")
        if not known_zero(fence.unresolved_admission_claims):
            blockers.append("unresolved-admission-claims-or-unknown")

    if blockers:
        return PromotionDecision("refused", tuple(blockers))
    return PromotionDecision("ready-for-atomic-revalidation", ())
