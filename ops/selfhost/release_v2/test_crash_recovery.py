"""Actual local process death; not a production or power-loss test."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest

from release_supervisor import Intent, Journal, Observation, Receipt, Refused, STEPS, Supervisor

INTENT = Intent("crash-fixture", "1"*40, "2"*40, "3"*64)

class FileFixture:
    def __init__(self, root, *, crash_effect=None):
        self.root = root
        self.crash_effect = crash_effect

    def acquire_generation(self, intent):
        return "fixture-1"

    def verify_authority(self, intent, generation, step):
        if self._marker(step).exists():
            raise Refused("fixture effect already occurred")

    def verify_observation_authority(self, intent, generation, step):
        pass

    def verify_completed(self, intent, generation, *, rolled_back):
        pass

    def _marker(self, step):
        return self.root / ("effect-" + step)

    def apply(self, intent, generation, step):
        with self._marker(step).open("x") as f:
            f.write(step)
            f.flush()
            os.fsync(f.fileno())
        if self.crash_effect == step:
            os._exit(77)

    def observe(self, intent, generation, step):
        status = Observation.COMPLETE if self._marker(step).exists() else Observation.NOT_APPLIED
        return Receipt(intent, generation, step, status, hashlib.sha256(step.encode()).hexdigest())


@unittest.skipUnless(hasattr(os, "fork"), "requires posix fork")
class ProcessCrashTests(unittest.TestCase):
    def run_child(self, root, mode, phase):
        pid = os.fork()
        if pid == 0:
            try:
                if mode != "effect":
                    original_replace = os.replace
                    def replace(source, dest, *args, **kwargs):
                        state = json.loads(Path(source).read_text())
                        pending = state["pending"] == phase
                        confirmed = state["pending"] is None and any(
                            p["step"] == phase for p in state["confirmed"]
                        )
                        target = pending if "pending" in mode else confirmed
                        if target and mode.startswith("before"):
                            os._exit(77)
                        original_replace(source, dest, *args, **kwargs)
                        if target:
                            os._exit(77)
                    os.replace = replace
                Supervisor(Journal(root), FileFixture(root, crash_effect=phase if mode=="effect" else None)).run(INTENT)
            except BaseException:
                os._exit(42)
            os._exit(43)
        _, status = os.waitpid(pid, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), 77)

    def test_actual_death_after_effect_and_atomic_publish_boundaries(self):
        for phase in ("stop_predecessor_web", "stop_retained_writers",
                      "verify_legacy_disposition", "verify_backup", "migrate", "start_candidate"):
            for mode in ("effect", "before-pending", "after-pending", "before-confirm", "after-confirm"):
                with self.subTest(phase=phase, mode=mode), tempfile.TemporaryDirectory() as path:
                    root = Path(path)
                    self.run_child(root, mode, phase)
                    supervisor = Supervisor(Journal(root),FileFixture(root))
                    if mode == "after-pending":
                        self.assertFalse((root / ("effect-" + phase)).exists())
                        with self.assertRaisesRegex(Refused, "no replay"):
                            supervisor.run(INTENT)
                        self.assertFalse((root / ("effect-" + phase)).exists())
                        continue
                    self.assertEqual(supervisor.run(INTENT), "confirmed")
                    self.assertEqual(len(list(root.glob("effect-*"))),len(STEPS))

if __name__ == "__main__":
    unittest.main()
