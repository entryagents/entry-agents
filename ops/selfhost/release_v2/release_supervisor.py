"""Same-host release coordination, without privileges in candidate artifacts.

This module controls durable ordering. Host-specific operations and evidence
belong to a separately installed, root-owned adapter. The adapter must enforce
the actual release and migration policies; a journal entry is not authority.
"""
from __future__ import annotations

import contextlib
from dataclasses import asdict, dataclass
import enum
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from typing import Protocol

# The old unversioned journal recorded backup before stopping writers. Its
# receipts cannot establish the revised post-stop disposition boundary.
CONTRACT_VERSION = 2
STEPS = (
    "preflight", "close_admission", "drain",
    "stop_predecessor_web", "stop_retained_writers", "verify_legacy_disposition",
    "verify_backup", "migrate", "verify_schema", "start_candidate",
    "verify_candidate", "verify_public", "reopen_admission",
)
RECOVERY_STEPS = ("restore_predecessor", "verify_predecessor", "reopen_predecessor")
HEX40 = re.compile(r"[a-f0-9]{40}\Z")
HEX64 = re.compile(r"[a-f0-9]{64}\Z")
IDENT = re.compile(r"[a-zA-Z0-9_-]{1,96}\Z")
GEN = re.compile(r"[a-zA-Z0-9_.:-]{1,128}\Z")
MAX_JOURNAL = 64 * 1024


class Refused(RuntimeError):
    """Fail closed, with a redacted reason."""


class Observation(enum.Enum):
    COMPLETE = "complete"
    NOT_APPLIED = "not-applied"
    UNKNOWN = "unknown"


@dataclass(frozen=True, slots=True)
class Intent:
    attempt: str
    previous: str
    target: str
    artifact: str

    def validate(self) -> None:
        for value, pattern in (
            (self.attempt, IDENT), (self.previous, HEX40),
            (self.target, HEX40), (self.artifact, HEX64),
        ):
            if type(value) is not str or not pattern.fullmatch(value):
                raise Refused("invalid release identity")
        if self.previous == self.target or any(
            value == "0" * len(value) for value in (self.previous, self.target, self.artifact)
        ):
            raise Refused("invalid release transition")


@dataclass(frozen=True, slots=True)
class Receipt:
    intent: Intent
    generation: str
    step: str
    observation: Observation
    evidence: str  # digest of independently observed evidence, not authorization itself

    def validate(self, intent: Intent, generation: str, step: str) -> None:
        if (
            type(self.intent) is not Intent or self.intent != intent
            or type(self.generation) is not str or self.generation != generation
            or type(self.step) is not str or self.step != step
            or type(self.observation) is not Observation
            or type(self.evidence) is not str or not HEX64.fullmatch(self.evidence)
            or self.evidence == "0" * 64
        ):
            raise Refused("receipt identity mismatch")


class Adapter(Protocol):
    """Trusted host boundary; never provided by a candidate or request body.

    verify_authority must check exact current repository SHA/required CI,
    independently recorded artifact, release intent, retained rollback, host
    configuration and (after fencing) the active generation. Each effect must
    itself atomically enforce the relevant preconditions (including the fence).
    observe must establish current truth, not echo an apply response or read
    the supervisor journal. The adapter's actual effects are not implemented
    by this module. close_admission must persist external ingress and
    publisher closure; drain is only a preliminary idle observation while
    legacy embedded producers remain alive. It is not a migration fence.
    stop_predecessor_web must independently confirm the exact predecessor
    unit, process tree and listener stopped. stop_retained_writers must
    separately authenticate the full remaining producer inventory and
    establish durable exclusion of all legacy writers, including possible
    reactivation. It is not authority to stop arbitrary units.
    verify_legacy_disposition is read-only: under that held exclusion,
    independently observe both actual durable stores and refuse unresolved
    starts, jobs, hooks, claims, writers or nonterminal work; preserve queued
    prompts and predecessor-affine history. A preliminary zero count or
    web-unit stop alone is insufficient. verify_backup must establish fresh
    recoverability after that disposition, and every later effect must
    atomically revalidate the same exclusion and evidence. Candidate startup
    may itself produce work; keep external admission closed and verify
    candidate effects before reopening. It must not stop a predecessor
    implicitly. Recovery authenticates and restores the exact previously
    running writer set only after reconciling any ambiguous partial effect.
    """
    def acquire_generation(self, intent: Intent) -> str: ...
    def verify_authority(self, intent: Intent, generation: str, step: str) -> None: ...
    def verify_completed(self, intent: Intent, generation: str, *, rolled_back: bool) -> None: ...
    def verify_observation_authority(self, intent: Intent, generation: str, step: str) -> None: ...
    def verify_recovery_authority(self, intent: Intent, generation: str, step: str) -> None: ...
    def apply(self, intent: Intent, generation: str, step: str) -> None: ...
    def observe(self, intent: Intent, generation: str, step: str) -> Receipt: ...


def _secure_file(fd: int, owner: int) -> None:
    s = os.fstat(fd)
    if not stat.S_ISREG(s.st_mode) or s.st_uid != owner or s.st_nlink != 1 or s.st_mode & 0o077:
        raise Refused("unsafe release state file")


class Journal:
    """Single-owner state directory and one durable flock across all attempts."""
    def __init__(self, root: Path, *, lock_path: Path | None = None):
        self.root = root
        self.lock_path = lock_path if lock_path is not None else root / "supervisor.lock"
        self.owner = os.geteuid()
        s = root.lstat()
        if not stat.S_ISDIR(s.st_mode) or s.st_uid != self.owner or s.st_mode & 0o077:
            raise Refused("unsafe release state directory")
        self.path = root / "current.json"

    @contextlib.contextmanager
    def lock(self):
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            _secure_file(fd, self.owner)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise Refused("another release owns the lock") from exc
            yield
        finally:
            os.close(fd)

    def read(self) -> dict | None:
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as f:
            _secure_file(f.fileno(), self.owner)
            raw = f.read(MAX_JOURNAL + 1)
        if len(raw) > MAX_JOURNAL:
            raise Refused("release journal exceeds limit")
        try:
            data = json.loads(raw, object_pairs_hook=_unique)
            _validate_state(data)
        except (ValueError, TypeError, KeyError) as exc:
            raise Refused("invalid release journal") from exc
        return data

    def reject_reused_attempt(self, intent: Intent) -> None:
        path = self.root / ("completed-" + intent.attempt + ".json")
        # Any record at this identity means it cannot be freshly enrolled.
        try:
            path.lstat()
        except FileNotFoundError:
            return
        raise Refused("attempt identity was already archived")

    def archive(self, data: dict) -> None:
        """Preserve completed evidence under an attempt-specific immutable name."""
        _validate_state(data)
        if not _terminal(data):
            raise Refused("cannot archive incomplete attempt")
        path = self.root / ("completed-" + data["intent"]["attempt"] + ".json")
        payload = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        fd, name = tempfile.mkstemp(prefix=".archive-", dir=self.root)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            try:
                existing_fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            except FileNotFoundError:
                # The protected state directory and held supervisor lock
                # serialize archive creation across all attempts.
                os.replace(name, path)
            else:
                with os.fdopen(existing_fd, "rb") as f:
                    _secure_file(f.fileno(), self.owner)
                    if f.read(MAX_JOURNAL + 1) != payload:
                        raise Refused("conflicting historical attempt")
            dfd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def write(self, data: dict) -> None:
        _validate_state(data)
        payload = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        if len(payload) > MAX_JOURNAL:
            raise Refused("release journal exceeds limit")
        fd, name = tempfile.mkstemp(prefix=".release-", dir=self.root)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            os.replace(name, self.path)
            dfd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        finally:
            if os.path.exists(name):
                os.unlink(name)


def _unique(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def _terminal(data: dict) -> bool:
    return ((len(data["confirmed"]) == len(STEPS) and data["pending"] is None
             and not data["recovery"])
            or (len(data["recovery"]) == len(RECOVERY_STEPS)
                and data["recovery_pending"] is None))


def _validate_prefix(confirmed, pending, steps) -> None:
    if type(confirmed) is not list or len(confirmed) > len(steps):
        raise ValueError("confirmed list")
    for i, row in enumerate(confirmed):
        if (type(row) is not dict or set(row) != {"step", "evidence"}
                or row["step"] != steps[i] or type(row["evidence"]) is not str
                or not HEX64.fullmatch(row["evidence"]) or row["evidence"] == "0"*64):
            raise ValueError("invalid confirmed step")
    if pending is not None and (len(confirmed) == len(steps) or pending != steps[len(confirmed)]):
        raise ValueError("invalid pending step")


def _validate_state(data: dict) -> None:
    if type(data) is not dict:
        raise ValueError("journal shape")
    # Never reinterpret older receipts as evidence of the stronger contract,
    # even if their prefix looks identical or the old attempt was terminal.
    if ("contract_version" not in data
            or type(data["contract_version"]) is not int
            or data["contract_version"] != CONTRACT_VERSION):
        raise Refused("unsupported release journal contract; owner reconciliation required")
    if set(data) != {
        "contract_version", "intent", "generation", "confirmed", "pending",
        "recovery", "recovery_pending"
    }:
        raise ValueError("journal shape")
    if type(data["intent"]) is not dict or set(data["intent"]) != {"attempt", "previous", "target", "artifact"}:
        raise ValueError("intent shape")
    Intent(**data["intent"]).validate()
    generation = data["generation"]
    if type(generation) is not str or not GEN.fullmatch(generation):
        raise ValueError("generation")
    _validate_prefix(data["confirmed"], data["pending"], STEPS)
    _validate_prefix(data["recovery"], data["recovery_pending"], RECOVERY_STEPS)
    if (len(data["confirmed"]) == len(STEPS)
            and (data["recovery"] or data["recovery_pending"] is not None)):
        raise ValueError("completed forward transition cannot be recovered")


class Supervisor:
    def __init__(self, journal: Journal, adapter: Adapter):
        self.journal, self.adapter = journal, adapter

    def run(self, intent: Intent) -> str:
        """Start or recover one exact attempt. Never replay an uncertain effect."""
        intent.validate()
        with self.journal.lock():
            state = self.journal.read()
            if state is not None and state["intent"] != asdict(intent):
                self.journal.reject_reused_attempt(intent)
                prior = Intent(**state["intent"])
                rolled_back = len(state["recovery"]) == len(RECOVERY_STEPS)
                expected_previous = prior.previous if rolled_back else prior.target
                if (not _terminal(state) or expected_previous != intent.previous
                        or prior.attempt == intent.attempt):
                    raise Refused("different release already enrolled")
                prior_generation = state["generation"]
                prior_step = "reopen_predecessor" if rolled_back else "reopen_admission"
                self.adapter.verify_completed(prior, prior_generation, rolled_back=rolled_back)
                receipt = self.adapter.observe(prior, prior_generation, prior_step)
                if type(receipt) is not Receipt:
                    raise Refused("invalid predecessor receipt")
                receipt.validate(prior, prior_generation, prior_step)
                if receipt.observation is not Observation.COMPLETE:
                    raise Refused("predecessor not verified")
                self.journal.archive(state)
                state = None
            if state is None:
                self.journal.reject_reused_attempt(intent)
                # Adapter checks intent authenticity and does not mutate admission here.
                # The allocation must be stable and idempotent for this exact intent.
                generation = self.adapter.acquire_generation(intent)
                if type(generation) is not str or not GEN.fullmatch(generation):
                    raise Refused("invalid authority generation")
                self.adapter.verify_authority(intent, generation, "preflight")
                state = {"contract_version": CONTRACT_VERSION,
                         "intent": asdict(intent), "generation": generation,
                         "confirmed": [], "pending": None,
                         "recovery": [], "recovery_pending": None}
                self.journal.write(state)
            generation = state["generation"]
            if state["recovery"] or state["recovery_pending"] is not None:
                raise Refused("recovery selected; forward deployment retired")
            while len(state["confirmed"]) < len(STEPS):
                step = STEPS[len(state["confirmed"])]
                if state["pending"] is None:
                    self.adapter.verify_authority(intent, generation, step)
                    # Record before any possibly irreversible effect.
                    state["pending"] = step
                    self.journal.write(state)
                    try:
                        self.adapter.apply(intent, generation, step)
                    except Exception:
                        # A lost response doesn't prove absence: observe exact state.
                        pass
                try:
                    # Observation permission is distinct from effect permission:
                    # the postcondition may already invalidate the latter.
                    self.adapter.verify_observation_authority(intent, generation, step)
                    receipt = self.adapter.observe(intent, generation, step)
                except Exception as exc:
                    raise Refused("phase observation unavailable; no replay") from exc
                if type(receipt) is not Receipt:
                    raise Refused("invalid phase receipt")
                receipt.validate(intent, generation, step)
                if receipt.observation is not Observation.COMPLETE:
                    # Even a negative observation is not a retry authorization.
                    raise Refused("phase not confirmed; no replay")
                state["confirmed"].append({"step": step, "evidence": receipt.evidence})
                state["pending"] = None
                self.journal.write(state)
            # A completed journal is not live readiness evidence.
            self.adapter.verify_completed(intent, generation, rolled_back=False)
            final = self.adapter.observe(intent, generation, "reopen_admission")
            if type(final) is not Receipt:
                raise Refused("invalid final receipt")
            final.validate(intent, generation, "reopen_admission")
            if final.observation is not Observation.COMPLETE:
                raise Refused("final live state not confirmed")
            return "confirmed"


    def recover_predecessor(self, intent: Intent) -> str:
        """Owner-authorized rollback; never infer schema safety from our journal.

        The independently trusted adapter must refuse unless pending effects
        (including a partial retained-writer stop) have been conclusively
        reconciled, no candidate work was admitted even internally, durable
        state is preserved, all exact prior writer artifacts are verified, the
        schema is known compatible, and the same release fence remains held.
        It must restore only the authenticated prior writer set and keep
        validating those preconditions until that set is healthy.
        No down migration or restore of production data is performed here.
        """
        intent.validate()
        with self.journal.lock():
            state = self.journal.read()
            if state is None or state["intent"] != asdict(intent):
                raise Refused("rollback requires exact enrolled attempt")
            if len(state["confirmed"]) == len(STEPS):
                raise Refused("completed release requires a new release intent")
            generation = state["generation"]
            while len(state["recovery"]) < len(RECOVERY_STEPS):
                step = RECOVERY_STEPS[len(state["recovery"])]
                if state["recovery_pending"] is None:
                    self.adapter.verify_recovery_authority(intent, generation, step)
                    state["recovery_pending"] = step
                    self.journal.write(state)
                    try:
                        self.adapter.apply(intent, generation, step)
                    except Exception:
                        pass
                try:
                    # Observation permission is distinct from effect permission:
                    # the postcondition may already invalidate the latter.
                    self.adapter.verify_observation_authority(intent, generation, step)
                    receipt = self.adapter.observe(intent, generation, step)
                except Exception as exc:
                    raise Refused("rollback observation unavailable; no replay") from exc
                if type(receipt) is not Receipt:
                    raise Refused("invalid rollback receipt")
                receipt.validate(intent, generation, step)
                if receipt.observation is not Observation.COMPLETE:
                    raise Refused("rollback not confirmed; no replay")
                state["recovery"].append({"step": step, "evidence": receipt.evidence})
                state["recovery_pending"] = None
                self.journal.write(state)
            self.adapter.verify_completed(intent, generation, rolled_back=True)
            receipt = self.adapter.observe(intent, generation, "reopen_predecessor")
            if type(receipt) is not Receipt:
                raise Refused("invalid final rollback receipt")
            receipt.validate(intent, generation, "reopen_predecessor")
            if receipt.observation is not Observation.COMPLETE:
                raise Refused("rollback live state not confirmed")
            return "rolled-back"
