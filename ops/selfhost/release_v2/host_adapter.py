"""Process transport for an independently installed local release authority.

This does not implement host authority, nor does it grant candidate artifacts
access to production services or credentials. There is intentionally no
in-repository default hook. Operator installation and conformance are separate.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import json
import os
from pathlib import Path
import selectors
import signal
import stat
import subprocess
import time

from release_supervisor import (
    CONTRACT_VERSION, Intent, Journal, Observation, Receipt, Refused, Supervisor, _unique
)

CONFIG = Path("/etc/entry-release-v2/intent.json")
STATE = Path("/var/lib/entry-release-v2")
LOCK = Path("/etc/entry-release/promoter.lock")
HOOK = Path("/usr/local/libexec/entry-release-v2-host")
LIMIT = 32 * 1024
TIMEOUTS = {"generation": 10, "authorize": 10, "completed": 15,
            "authorize-recovery": 10, "authorize-observation": 10, "observe": 20, "apply": 180}


def protected_path(path: Path, *, file: bool, executable: bool = False) -> None:
    """Require a fixed path wholly under non-group/world-writable root ownership."""
    if not path.is_absolute() or ".." in path.parts:
        raise Refused("invalid authority path")
    for part in reversed((path, *path.parents)):
        s = part.lstat()
        leaf = part == path
        want_file = leaf and file
        if not (stat.S_ISREG(s.st_mode) if want_file else stat.S_ISDIR(s.st_mode)):
            raise Refused("unsafe authority path type")
        if s.st_uid != 0 or s.st_mode & 0o022:
            raise Refused("unsafe authority path ownership")
        if want_file and (s.st_nlink != 1 or s.st_mode & 0o077):
            raise Refused("unsafe private authority file")
        if want_file and executable and not (s.st_mode & stat.S_IXUSR):
            raise Refused("authority hook not executable")
    if not file and path.stat().st_mode & 0o077:
        raise Refused("release state directory not private")


def _parse(raw: bytes):
    try:
        return json.loads(raw, object_pairs_hook=_unique)
    except (UnicodeError, ValueError) as exc:
        raise Refused("malformed authority response") from exc


def _execute_hook(hook: Path, method: str, data: dict, timeout: float) -> dict:
    """Run one local trusted hook without shell, inherited environment or secret logs."""
    payload = json.dumps(data, separators=(",", ":")).encode()
    if len(payload) > LIMIT:
        raise Refused("authority request exceeds limit")
    deadline = time.monotonic() + timeout
    try:
        p = subprocess.Popen(
            [str(hook), method], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"},
            cwd="/", start_new_session=True, close_fds=True,
        )
    except OSError as exc:
        raise Refused("authority hook unavailable") from exc
    reaped = False
    try:
        assert p.stdin is not None and p.stdout is not None
        # Payload is bounded and written with the same deadline as reads.
        writefd, readfd = p.stdin.fileno(), p.stdout.fileno()
        os.set_blocking(writefd, False)
        os.set_blocking(readfd, False)
        collected = bytearray()
        remaining = memoryview(payload)
        with selectors.DefaultSelector() as sel:
            sel.register(writefd, selectors.EVENT_WRITE)
            sel.register(readfd, selectors.EVENT_READ)
            while sel.get_map():
                budget = deadline - time.monotonic()
                if budget <= 0:
                    raise Refused("authority hook deadline exceeded")
                events = sel.select(budget)
                if not events:
                    raise Refused("authority hook deadline exceeded")
                for key, _ in events:
                    if key.fd == writefd:
                        try:
                            count = os.write(writefd, remaining)
                        except BlockingIOError:
                            continue
                        remaining = remaining[count:]
                        if not remaining:
                            sel.unregister(writefd)
                            p.stdin.close()
                    else:
                        try:
                            chunk = os.read(readfd, min(4096, LIMIT + 1 - len(collected)))
                        except BlockingIOError:
                            continue
                        if not chunk:
                            sel.unregister(readfd)
                            p.stdout.close()
                        else:
                            collected.extend(chunk)
                            if len(collected) > LIMIT:
                                raise Refused("authority response exceeds limit")
        # Observe leader exit without reaping it. Its PID stays reserved
        # while signaling its remaining group, including children that closed
        # inherited pipes and would otherwise outlive a successful hook.
        while True:
            child = os.waitid(os.P_PID, p.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            if child is not None:
                break
            budget = deadline - time.monotonic()
            if budget <= 0:
                raise Refused("authority hook deadline exceeded")
            time.sleep(min(0.01, budget))
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        code = p.wait(timeout=1)
        reaped = True
        if code != 0:
            raise Refused("authority hook refused")
        result = _parse(bytes(collected))
        if type(result) is not dict:
            raise Refused("invalid authority response")
        return result
    except (OSError, subprocess.SubprocessError) as exc:
        raise Refused("authority execution unavailable") from exc
    finally:
        if not reaped:
            # Signal the child group before reaping its leader, even if the
            # leader already exited while another group member holds the pipe.
            # This is not proof that any externally committed action stopped.
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            p.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        if p.stdin is not None:
            p.stdin.close()
        if p.stdout is not None:
            p.stdout.close()


class LocalHostAdapter:
    def _call(self, method, intent, generation=None, step=None, rolled_back=None):
        protected_path(HOOK, file=True, executable=True)
        data = {"contract_version": CONTRACT_VERSION,
                "intent": asdict(intent), "generation": generation,
                "step": step, "rolled_back": rolled_back}
        r = _execute_hook(HOOK, method, data, TIMEOUTS[method])
        if (type(r.get("contract_version")) is not int
                or r["contract_version"] != CONTRACT_VERSION):
            raise Refused("authority hook contract mismatch")
        if (r.get("method") != method or r.get("intent") != asdict(intent)
                or r.get("step") != step or r.get("rolled_back") is not rolled_back):
            raise Refused("authority response binding mismatch")
        expected = {"contract_version", "method", "intent", "generation",
                    "step", "rolled_back", "result"}
        if method == "observe":
            expected |= {"evidence"}
        if set(r) != expected or (method != "generation" and r.get("generation") != generation):
            raise Refused("authority response shape mismatch")
        return r

    def acquire_generation(self, intent):
        r = self._call("generation", intent)
        if r["result"] != "verified":
            raise Refused("generation not verified")
        return r["generation"]

    def verify_authority(self, intent, generation, step):
        if self._call("authorize", intent, generation, step)["result"] != "verified":
            raise Refused("phase authorization not verified")

    def verify_observation_authority(self, intent, generation, step):
        if self._call("authorize-observation", intent, generation, step)["result"] != "verified":
            raise Refused("observation authorization not verified")

    def verify_recovery_authority(self, intent, generation, step):
        if self._call("authorize-recovery", intent, generation, step)["result"] != "verified":
            raise Refused("recovery authorization not verified")

    def verify_completed(self, intent, generation, *, rolled_back):
        if self._call("completed", intent, generation, rolled_back=rolled_back)["result"] != "verified":
            raise Refused("completion not independently verified")

    def apply(self, intent, generation, step):
        if self._call("apply", intent, generation, step)["result"] != "returned":
            raise Refused("effect acknowledgement unavailable")

    def observe(self, intent, generation, step):
        r = self._call("observe", intent, generation, step)
        try:
            observed = Observation(r["result"])
        except (TypeError, ValueError) as exc:
            raise Refused("invalid observed result") from exc
        return Receipt(intent, generation, step, observed, r["evidence"])


def _read_intent() -> Intent:
    protected_path(CONFIG, file=True)
    fd = os.open(CONFIG, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as f:
        s = os.fstat(f.fileno())
        if (s.st_uid != 0 or s.st_mode & 0o077 or s.st_nlink != 1
                or not stat.S_ISREG(s.st_mode)):
            raise Refused("unsafe intent file")
        raw = f.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise Refused("intent exceeds limit")
    value = _parse(raw)
    if type(value) is not dict or set(value) != {"attempt", "previous", "target", "artifact"}:
        raise Refused("invalid intent shape")
    intent = Intent(**value)
    intent.validate()
    return intent


def main() -> int:
    parser = argparse.ArgumentParser(description="Owner-local Entry release supervisor")
    parser.add_argument("action", choices=("check-installation", "deploy", "recover-predecessor"))
    action = parser.parse_args().action
    try:
        if os.geteuid() != 0:
            raise Refused("owner-local release authority required")
        intent = _read_intent()
        protected_path(STATE, file=False)
        protected_path(LOCK, file=True)
        protected_path(HOOK, file=True, executable=True)
        if action == "check-installation":
            print("Protected paths and intent shape verified; no authority or release tested.")
            return 0
        supervisor = Supervisor(Journal(STATE, lock_path=LOCK), LocalHostAdapter())
        print(supervisor.run(intent) if action == "deploy" else supervisor.recover_predecessor(intent))
        return 0
    except (Refused, OSError, ValueError):
        print("Release not confirmed; inspect the protected owner journal.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
