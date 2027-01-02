import hashlib
import json
from dataclasses import asdict
import os
from pathlib import Path
import tempfile
import unittest

from release_supervisor import (
    Adapter, CONTRACT_VERSION, Intent, Journal, Observation, Receipt, Refused, STEPS, RECOVERY_STEPS, Supervisor
)

BASE = Intent("release-one", "1"*40, "2"*40, "3"*64)
OTHER = Intent("release-two", "2"*40, "4"*40, "5"*64)

class FakeHost:
    """Disposable stand-in. No real DB, processes, network or authorization."""
    def __init__(self):
        self.generations = {}
        self.actual = set()
        self.calls = []
        self.denied = None
        self.fail_before = None
        self.lost_after = None
        self.bad_receipt = None
        self.observe_error = None

    def acquire_generation(self, intent):
        return self.generations.setdefault(intent, f"test-{len(self.generations)+1:04d}")

    def verify_authority(self, intent, generation, step):
        if generation != self.generations.get(intent) or step == self.denied:
            raise Refused("test authority rejected")

    def verify_completed(self, intent, generation, *, rolled_back):
        self.verify_authority(intent, generation, "reopen_predecessor" if rolled_back else "reopen_admission")

    def verify_observation_authority(self, intent, generation, step):
        if generation != self.generations.get(intent):
            raise Refused("test observation authority rejected")

    def verify_recovery_authority(self, intent, generation, step):
        self.verify_authority(intent, generation, step)

    def apply(self, intent, generation, step):
        self.calls.append(step)
        if step == self.fail_before:
            raise RuntimeError("test failed before effect")
        self.actual.add((intent, generation, step))
        if step == self.lost_after:
            raise RuntimeError("test lost acknowledgement")

    def observe(self, intent, generation, step):
        if step == self.observe_error:
            raise RuntimeError("test lost observation")
        observed = Observation.COMPLETE if (intent, generation, step) in self.actual else Observation.NOT_APPLIED
        digest = hashlib.sha256(step.encode()).hexdigest()
        if self.bad_receipt == step:
            return Receipt(OTHER, generation, step, observed, digest)
        return Receipt(intent, generation, step, observed, digest)


class Suite(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.j = Journal(self.root)
        self.host = FakeHost()
        self.s = Supervisor(self.j, self.host)

    def test_happy_path(self):
        self.assertEqual(self.s.run(BASE), "confirmed")
        self.assertEqual(self.host.calls, list(STEPS))
        self.assertIsNone(self.j.read()["pending"])
        self.assertEqual(self.j.read()["contract_version"], CONTRACT_VERSION)
        self.assertLess(STEPS.index("stop_retained_writers"), STEPS.index("verify_legacy_disposition"))
        self.assertLess(STEPS.index("verify_legacy_disposition"), STEPS.index("verify_backup"))
        self.assertLess(STEPS.index("verify_backup"), STEPS.index("migrate"))
        # Completed journals are reverified; effects never replay.
        self.assertEqual(self.s.run(BASE), "confirmed")
        self.assertEqual(self.host.calls, list(STEPS))

    def test_different_release_blocked(self):
        self.host.fail_before = "migrate"
        with self.assertRaises(Refused):
            self.s.run(BASE)
        with self.assertRaises(Refused):
            self.s.run(OTHER)

    def test_successor_replaces_only_verified_terminal_attempt(self):
        self.s.run(BASE)
        self.host.calls.clear()
        self.assertEqual(self.s.run(OTHER), "confirmed")
        self.assertEqual(self.host.calls, list(STEPS))
        self.assertTrue((self.root / "completed-release-one.json").is_file())
        self.assertEqual(self.j.read()["intent"]["target"], OTHER.target)

    def test_recovery_fences_forward(self):
        self.host.fail_before = "start_candidate"
        with self.assertRaises(Refused):
            self.s.run(BASE)
        self.assertEqual(self.s.recover_predecessor(BASE), "rolled-back")
        self.assertEqual(self.host.calls[-3:], list(RECOVERY_STEPS))
        before = self.host.calls.copy()
        with self.assertRaises(Refused):
            self.s.run(BASE)
        self.assertEqual(self.s.recover_predecessor(BASE), "rolled-back")
        self.assertEqual(self.host.calls, before)

    def test_recovery_refuses_bad_authority(self):
        self.host.fail_before = "migrate"
        with self.assertRaises(Refused):
            self.s.run(BASE)
        self.host.denied = "restore_predecessor"
        with self.assertRaises(Refused):
            self.s.recover_predecessor(BASE)
        self.assertNotIn("restore_predecessor", self.host.calls)

    def test_archived_attempt_not_reused(self):
        self.s.run(BASE)
        self.s.run(OTHER)
        repeated = Intent(BASE.attempt, OTHER.target, "6"*40, "7"*64)
        before = self.host.calls.copy()
        with self.assertRaisesRegex(Refused, "archived"):
            self.s.run(repeated)
        self.assertEqual(before, self.host.calls)

    def test_crash_after_effect_resume_does_not_need_effect_permission(self):
        for step in STEPS:
            with self.subTest(step=step), tempfile.TemporaryDirectory() as d:
                h = FakeHost()
                s = Supervisor(Journal(Path(d)), h)
                original = h.apply
                def apply(intent, generation, current):
                    original(intent, generation, current)
                    if current == step:
                        h.denied = current
                        raise KeyboardInterrupt()
                h.apply = apply
                with self.assertRaises(KeyboardInterrupt):
                    s.run(BASE)
                h.apply = original
                # A positively observed completed effect is not repeated
                # even though its original authorization no longer passes.
                if step == "reopen_admission":
                    h.verify_completed = lambda *args, **kwargs: None
                self.assertEqual(s.run(BASE), "confirmed")
                self.assertEqual(h.calls, list(STEPS))

    def test_rollback_resume_after_effect(self):
        self.host.fail_before = "start_candidate"
        with self.assertRaises(Refused):
            self.s.run(BASE)
        original = self.host.apply
        def apply(intent, generation, step):
            original(intent, generation, step)
            if step == "restore_predecessor":
                self.host.denied = step
                raise KeyboardInterrupt()
        self.host.apply = apply
        with self.assertRaises(KeyboardInterrupt):
            self.s.recover_predecessor(BASE)
        self.host.apply = original
        self.assertEqual(self.s.recover_predecessor(BASE), "rolled-back")
        self.assertEqual(self.host.calls.count("restore_predecessor"), 1)

    def test_second_release_cannot_inherit_previous_migration_evidence(self):
        self.s.run(BASE)
        self.host.fail_before = "migrate"
        with self.assertRaises(Refused):
            self.s.run(OTHER)
        self.assertEqual(self.j.read()["pending"], "migrate")
        self.assertNotEqual(self.host.generations[BASE], self.host.generations[OTHER])

    def test_invalid_generation_rejected_before_effect(self):
        self.host.acquire_generation = lambda _: "../bad"
        with self.assertRaisesRegex(Refused, "invalid authority generation"):
            self.s.run(BASE)
        self.assertFalse(self.host.calls)
        self.assertIsNone(self.j.read())

    def test_reuse_after_recovery_refused(self):
        self.host.fail_before = "start_candidate"
        with self.assertRaises(Refused):
            self.s.run(BASE)
        self.s.recover_predecessor(BASE)
        self.host.fail_before = None
        replacement = Intent("release-two", BASE.previous, OTHER.target, OTHER.artifact)
        self.s.run(replacement)
        repeat = Intent(BASE.attempt, replacement.target, "6"*40, "7"*64)
        before = self.host.calls.copy()
        with self.assertRaisesRegex(Refused, "archived"):
            self.s.run(repeat)
        self.assertEqual(before,self.host.calls)

    def test_exclusive_lock(self):
        with self.j.lock():
            with self.assertRaisesRegex(Refused, "another release"):
                self.s.run(BASE)
        self.assertEqual(self.host.calls, [])

    def test_unsafe_lock_link(self):
        other = self.root / "other"
        other.write_text("")
        (self.root / "supervisor.lock").symlink_to(other)
        with self.assertRaises(OSError):
            self.s.run(BASE)
        self.assertEqual(self.host.calls, [])

    def test_journal_corruption(self):
        p = self.root / "current.json"
        p.write_text('{"intent":null,"intent":null}')
        p.chmod(0o600)
        with self.assertRaises(Refused):
            self.s.run(BASE)
        self.assertEqual(self.host.calls, [])

    def test_legacy_journal_refused_before_generation_or_effect(self):
        legacy_steps = (
            "preflight", "close_admission", "drain", "verify_backup",
            "stop_predecessor_web", "migrate", "verify_schema",
            "start_candidate", "verify_candidate", "verify_public", "reopen_admission",
        )
        for n in (0, 3, 4, 6, len(legacy_steps)):
            for version in (None, 1, True, "2"):
                with self.subTest(prefix=n, version=version):
                    data = {
                        "intent": asdict(BASE), "generation": "prior-generation",
                        "confirmed": [{"step": step, "evidence": "a"*64}
                                      for step in legacy_steps[:n]],
                        "pending": legacy_steps[n] if n < len(legacy_steps) else None,
                        "recovery": [], "recovery_pending": None,
                    }
                    if version is not None:
                        data["contract_version"] = version
                    p = self.root / "current.json"
                    original = json.dumps(data)
                    p.write_text(original)
                    p.chmod(0o600)
                    with self.assertRaisesRegex(Refused, "contract"):
                        self.s.run(BASE)
                    with self.assertRaisesRegex(Refused, "contract"):
                        self.s.recover_predecessor(BASE)
                    self.assertEqual(self.host.calls, [])
                    self.assertEqual(self.host.generations, {})
                    self.assertEqual(p.read_text(), original)

    def test_new_version_cannot_label_old_order_as_confirmed(self):
        p = self.root / "current.json"
        state = {
            "contract_version": CONTRACT_VERSION,
            "intent": asdict(BASE), "generation": "prior-generation",
            "confirmed": [{"step": step, "evidence": "a"*64}
                          for step in ("preflight", "close_admission", "drain", "verify_backup")],
            "pending": "stop_predecessor_web", "recovery": [], "recovery_pending": None,
        }
        p.write_text(json.dumps(state))
        p.chmod(0o600)
        with self.assertRaisesRegex(Refused, "invalid release journal"):
            self.s.run(BASE)
        self.assertEqual(self.host.calls, [])

    def test_invalid_identity(self):
        for x in (Intent("bad/path", BASE.previous, BASE.target, BASE.artifact),
                  Intent("id", BASE.target, BASE.target, BASE.artifact),
                  Intent("id", BASE.previous, "0"*40, BASE.artifact)):
            with self.subTest(x=x), self.assertRaises(Refused):
                self.s.run(x)
        self.assertFalse(self.host.calls)

    def test_phase_failures(self):
        for step in STEPS:
            for failure in ("denied", "fail_before", "lost_after", "bad_receipt", "observe_error"):
                with self.subTest(step=step, failure=failure), tempfile.TemporaryDirectory() as d:
                    h = FakeHost()
                    j = Journal(Path(d))
                    s = Supervisor(j, h)
                    setattr(h, failure, step)
                    i = STEPS.index(step)
                    if failure == "lost_after":
                        self.assertEqual(s.run(BASE), "confirmed")
                        self.assertEqual(h.calls, list(STEPS))
                        continue
                    with self.assertRaises(Refused):
                        s.run(BASE)
                    self.assertEqual(h.calls, list(STEPS[:i + (failure != "denied")]))
                    before = h.calls.copy()
                    with self.assertRaises(Refused):
                        s.run(BASE)
                    self.assertEqual(h.calls, before)
                    setattr(h, failure, None)
                    if failure == "fail_before":
                        # Negative evidence does not retry. A trusted manual
                        # reconciliation must confirm what actually happened.
                        with self.assertRaises(Refused):
                            s.run(BASE)
                        self.assertEqual(h.calls, before)
                        continue
                    self.assertEqual(s.run(BASE), "confirmed")
                    self.assertEqual(h.calls, list(STEPS))

    def test_generated_phase_loss_matrix(self):
        # 8192 independent failure masks. Each selected step commits then loses
        # its acknowledgement. Observation, not return code, controls advancement.
        import itertools
        for flags in itertools.product((False, True), repeat=len(STEPS)):
            with tempfile.TemporaryDirectory() as d:
                h = FakeHost()
                def apply(intent, generation, step):
                    h.calls.append(step)
                    h.actual.add((intent, generation, step))
                    if flags[STEPS.index(step)]:
                        raise RuntimeError("lost synthetic reply")
                h.apply = apply
                self.assertEqual(Supervisor(Journal(Path(d)), h).run(BASE), "confirmed")
                self.assertEqual(h.calls, list(STEPS))

    def test_final_readback_not_just_journal(self):
        self.s.run(BASE)
        self.host.actual.remove((BASE, self.host.generations[BASE], "reopen_admission"))
        with self.assertRaises(Refused):
            self.s.run(BASE)
        self.assertEqual(self.host.calls, list(STEPS))

if __name__ == "__main__":
    unittest.main()
