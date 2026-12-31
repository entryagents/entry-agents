"""Synthetic, offline promotion gate cases; no provider or network access."""
from dataclasses import asdict, dataclass, replace
from itertools import product
import unittest
from types import SimpleNamespace

from promotion_gate import (
    CandidateEvidence,
    CheckEvidence,
    FenceEvidence,
    MainEvidence,
    PromotionIntent,
    assess_promotion,
)

TARGET = "a" * 40
SERVING = "b" * 40
DIGEST = "c" * 64
ATTEMPT = "attempt-1"
INTENT = PromotionIntent(ATTEMPT, TARGET, SERVING, DIGEST, True)
MAIN = MainEvidence(TARGET, True)
CHECKS = CheckEvidence(TARGET, True)
CANDIDATE = CandidateEvidence(ATTEMPT, TARGET, DIGEST, True, True, True, True, True)
FENCE = FenceEvidence(ATTEMPT, SERVING, "gen-1", True, True, True, True, 0, 0)


class PromotionGateTest(unittest.TestCase):
    def test_complete_evidence_is_only_ready_for_revalidation(self):
        result = assess_promotion(INTENT, MAIN, CHECKS, CANDIDATE, FENCE)
        self.assertEqual(result.status, "ready-for-atomic-revalidation")
        self.assertEqual(result.blockers, ())
        self.assertEqual(assess_promotion(INTENT, MAIN, CHECKS, CANDIDATE, FENCE), result)

    def test_absent_sources_fail_closed(self):
        cases = (
            (None, CHECKS, CANDIDATE, FENCE, "main-unverified-or-superseded"),
            (MAIN, None, CANDIDATE, FENCE, "required-checks-unverified"),
            (MAIN, CHECKS, None, FENCE, "candidate-missing"),
            (MAIN, CHECKS, CANDIDATE, None, "admission-fence-missing"),
        )
        for main, checks, candidate, fence, blocker in cases:
            with self.subTest(blocker=blocker):
                result = assess_promotion(INTENT, main, checks, candidate, fence)
                self.assertEqual(result.status, "refused")
                self.assertIn(blocker, result.blockers)

    def test_raw_malformed_or_partial_evidence_is_explicit_refusal(self):
        cases = (
            (INTENT, PromotionIntent, "invalid-intent-shape"),
            (MAIN, MainEvidence, "invalid-main-evidence-shape"),
            (CHECKS, CheckEvidence, "invalid-check-evidence-shape"),
            (CANDIDATE, CandidateEvidence, "invalid-candidate-evidence-shape"),
            (FENCE, FenceEvidence, "invalid-fence-evidence-shape"),
        )
        values = [INTENT, MAIN, CHECKS, CANDIDATE, FENCE]
        for i, (value, expected, blocker) in enumerate(cases):
            raw = asdict(value)
            malformed = (
                {}, raw, {**raw, "unexpected": True},
                SimpleNamespace(**raw), [], "evidence", 1,
                object.__new__(expected),
            )
            for bad in malformed:
                with self.subTest(index=i, bad_type=type(bad).__name__):
                    args = values.copy()
                    args[i] = bad
                    result = assess_promotion(*args)
                    self.assertEqual(result.status, "refused")
                    self.assertIn(blocker, result.blockers)
        result = assess_promotion(None, MAIN, CHECKS, CANDIDATE, FENCE)
        self.assertEqual(result.status, "refused")
        self.assertIn("invalid-intent-shape", result.blockers)

        # Even a typed subclass with extra fields is not the controller's
        # exact evidence type. Slots also disallow attaching extra fields.
        @dataclass(frozen=True)
        class ExtendedIntent(PromotionIntent):
            extra: bool = True

        result = assess_promotion(ExtendedIntent(**asdict(INTENT)), MAIN, CHECKS, CANDIDATE, FENCE)
        self.assertEqual(result.status, "refused")
        self.assertIn("invalid-intent-shape", result.blockers)
        with self.assertRaises((AttributeError, TypeError)):
            object.__setattr__(INTENT, "unexpected", True)

    def test_malformed_field_values_never_evaluate_foreign_equality(self):
        class ForeignValue:
            def __eq__(self, other):
                raise AssertionError("untyped equality must not be invoked")

            def __bool__(self):
                raise AssertionError("untyped truthiness must not be invoked")

        class ForeignString(str):
            def __eq__(self, other):
                raise AssertionError("string subclass equality must not be invoked")

        values = [INTENT, MAIN, CHECKS, CANDIDATE, FENCE]
        identities = (
            (0, "attempt_id"), (0, "target_sha"), (0, "serving_sha"),
            (0, "artifact_digest"), (1, "sha"), (2, "sha"),
            (3, "attempt_id"), (3, "sha"), (3, "artifact_digest"),
            (4, "attempt_id"), (4, "serving_sha"), (4, "generation"),
        )
        flags = (
            (0, "verified_controller_intent"), (1, "authoritative"),
            (2, "verified_required_checks"), (3, "sealed_artifact_verified"),
            (3, "runtime_identity_verified"), (3, "candidate_health_verified"),
            (3, "migration_compatible_or_authorized"), (3, "rollback_retained"),
            (4, "exclusive_release_lock_held"), (4, "admission_closed"),
            (4, "old_workers_quiesced"), (4, "durable_state_retained"),
        )
        for i, field in identities + flags:
            for bad in (None, False, 1, [], {}, ForeignValue(), ForeignString("a"*40)):
                with self.subTest(index=i, field=field, bad_type=type(bad).__name__):
                    args = values.copy()
                    args[i] = replace(args[i], **{field: bad})
                    self.assertEqual(assess_promotion(*args).status, "refused")

    def test_binding_survives_supersession_and_retries(self):
        # Candidate from another attempt cannot impersonate a fresh build,
        # even when both use the same commit and hash.
        scenarios = (
            (replace(INTENT, target_sha=SERVING), MAIN, CHECKS, CANDIDATE, FENCE, "target-already-serving"),
            (replace(INTENT, target_sha="bad"), MAIN, CHECKS, CANDIDATE, FENCE, "invalid-intent-identity"),
            (replace(INTENT, target_sha="0"*40), MAIN, CHECKS, CANDIDATE, FENCE, "invalid-intent-identity"),
            (replace(INTENT, serving_sha="0"*40), MAIN, CHECKS, CANDIDATE, FENCE, "invalid-intent-identity"),
            (replace(INTENT, attempt_id=""), MAIN, CHECKS, CANDIDATE, FENCE, "invalid-intent-identity"),
            (replace(INTENT, artifact_digest="garbage"), MAIN, CHECKS, CANDIDATE, FENCE, "invalid-intent-identity"),
            (replace(INTENT, verified_controller_intent=False), MAIN, CHECKS, CANDIDATE, FENCE, "unverified-controller-intent"),
            (INTENT, replace(MAIN, sha=SERVING), CHECKS, CANDIDATE, FENCE, "main-unverified-or-superseded"),
            (INTENT, MAIN, replace(CHECKS, sha=SERVING), CANDIDATE, FENCE, "required-checks-unverified"),
            (INTENT, MAIN, CHECKS, replace(CANDIDATE, attempt_id="old-attempt"), FENCE, "candidate-identity-mismatch"),
            (INTENT, MAIN, CHECKS, replace(CANDIDATE, sha=SERVING), FENCE, "candidate-identity-mismatch"),
            (INTENT, MAIN, CHECKS, replace(CANDIDATE, artifact_digest="d"*64), FENCE, "candidate-identity-mismatch"),
            (INTENT, MAIN, CHECKS, CANDIDATE, replace(FENCE, attempt_id="old-attempt"), "admission-fence-identity-mismatch"),
            (INTENT, MAIN, CHECKS, CANDIDATE, replace(FENCE, serving_sha=TARGET), "admission-fence-identity-mismatch"),
            (INTENT, MAIN, CHECKS, CANDIDATE, replace(FENCE, generation=""), "admission-fence-identity-mismatch"),
        )
        for intent, main, checks, candidate, fence, blocker in scenarios:
            with self.subTest(blocker=blocker):
                result = assess_promotion(intent, main, checks, candidate, fence)
                self.assertEqual(result.status, "refused")
                self.assertIn(blocker, result.blockers)

    def test_every_combination_of_required_positive_observations(self):
        # Covers all 4,096 combinations, including verified intent;
        # only all gates true may pass.
        for flags in product((False, True), repeat=12):
            intent, m, c, seal, runtime, health, migration, rollback, lock, closed, quiet, durable = flags
            result = assess_promotion(
                replace(INTENT, verified_controller_intent=intent), replace(MAIN, authoritative=m),
                replace(CHECKS, verified_required_checks=c),
                replace(CANDIDATE, sealed_artifact_verified=seal,
                        runtime_identity_verified=runtime,
                        candidate_health_verified=health,
                        migration_compatible_or_authorized=migration,
                        rollback_retained=rollback),
                replace(FENCE, exclusive_release_lock_held=lock,
                        admission_closed=closed, old_workers_quiesced=quiet,
                        durable_state_retained=durable),
            )
            self.assertEqual(
                result.status == "ready-for-atomic-revalidation", all(flags),
                flags,
            )

    def test_activity_telemetry_requires_literal_known_zero(self):
        for active, pending in product((0, 1, 100, -1, None, False, 0.0, "0"), repeat=2):
            result = assess_promotion(
                INTENT, MAIN, CHECKS, CANDIDATE,
                replace(FENCE, active_user_runs=active, unresolved_admission_claims=pending),
            )
            self.assertEqual(
                result.status == "ready-for-atomic-revalidation",
                type(active) is int and active == 0 and type(pending) is int and pending == 0,
            )

    def test_truthy_non_boolean_evidence_is_not_verification(self):
        for value in (None, "true", 1, [], "ok"):
            for candidate in (replace(CANDIDATE, candidate_health_verified=value),
                              replace(CANDIDATE, sealed_artifact_verified=value)):
                result = assess_promotion(INTENT, MAIN, CHECKS, candidate, FENCE)
                self.assertEqual(result.status, "refused")


if __name__ == "__main__":
    unittest.main(verbosity=2)
