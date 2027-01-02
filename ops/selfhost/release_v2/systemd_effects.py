"""Fixed systemd service effects for an independently authorized Entry release.

This is a component of the real owner adapter, never a standalone launcher.
It cannot acquire admission, prove a backup, or grant migration permission.
The separately installed owner boundary must hold the generation fence and
canonical release lock, validate the release-specific registered unit digests,
and independently prove the migration journal/catalog before and after use.

No dynamic command, path, user, argument, environment or DSN from a caller is
executed. The local systemd manager loads the root-owned installed units.
A systemctl acknowledgement is NOT a confirmed effect.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
import pwd
from pathlib import Path
import re
import stat
import subprocess
from typing import Callable, ContextManager

from release_supervisor import HEX64, GEN, Intent, Refused
from systemd_observation import Release, observe, marker, protected_ancestors, cgroup_empty

SYSTEMCTL = "/usr/bin/systemctl"
UNIT_ROOT = Path("/etc/systemd/system")
NODE = "/opt/entry-node-24.24.0/bin/node"
CAPSULE_ROOT = Path("/opt/entry-release-v2/migration")
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"}
SHOW_KEYS = ("Id", "LoadState", "FragmentPath", "DropInPaths",
             "NeedDaemonReload", "ActiveState", "SubState", "MainPID",
             "WorkingDirectory", "User", "Group", "Type", "Restart",
             "KillMode", "UnitFileState", "RemainAfterExit", "Job")
EFFECTS = ("stop_predecessor_web", "migrate", "start_candidate")
UNIT_NAME = re.compile(r"entry-(?:app-release-[0-9a-f]{7}|release-migrate-[0-9a-f]{40})\.service\Z")


def _valid_unit(unit):
    if type(unit) is not str or not UNIT_NAME.fullmatch(unit):
        raise Refused("unexpected registered unit name")


@dataclass(frozen=True)
class RegisteredUnits:
    """Exact owner-registered unit digests, from the protected release plan.

    These must not come from a candidate artifact or untrusted intent JSON.
    A matching SHA alone is not proof of the owner authority registering it.
    """
    intent: Intent
    generation: str
    port: int
    predecessor_unit_sha256: str
    candidate_unit_sha256: str
    migration_unit_sha256: str
    migration_manifest_sha256: str

    def __post_init__(self):
        self.intent.validate()
        if (type(self.generation) is not str or not GEN.fullmatch(self.generation)
                or self.predecessor.unit == self.candidate.unit):
            raise Refused("invalid registered release boundary")
        for digest in (self.predecessor_unit_sha256, self.candidate_unit_sha256,
                       self.migration_unit_sha256, self.migration_manifest_sha256):
            if (type(digest) is not str or not HEX64.fullmatch(digest)
                    or digest == "0" * 64):
                raise Refused("invalid registered unit digest")

    @property
    def predecessor(self):
        return Release(self.intent.previous, self.port)

    @property
    def candidate(self):
        return Release(self.intent.target, self.port)

    @property
    def migration_unit(self):
        return "entry-release-migrate-" + self.intent.target + ".service"


def capsule_directory(release: Release) -> Path:
    return CAPSULE_ROOT / release.sha


def migration_unit_source(release: Release) -> bytes:
    """Candidate for owner-reviewed INSTALL, not an installer or launcher.

    Its direct-URL env file must be independently verified by the real authority
    as a dedicated, root-only, exact registered credential file containing
    only ENTRY_RELEASE_MIGRATION_DIRECT_URL. The guard must verify this
    file's contents and the executor has no supplemental groups or privilege.
    PID 1 loads it; this
    module never reads its values. Migration UID/GID are the existing dedicated
    selfhost executor identity from the protected release contract.
    """
    return (
        "[Unit]\n"
        "Description=Entry bounded release migration " + release.sha + "\n"
        "After=network-online.target\n"
        "Wants=network-online.target\n\n"
        "[Service]\n"
        "Type=oneshot\n"
        "User=993\nGroup=984\n"
        "WorkingDirectory=" + str(capsule_directory(release)) + "\n"
        "Environment=ENTRY_BOUNDED_RELEASE_MIGRATION=1\n"
        "EnvironmentFile=/etc/entry-release-v2/migration-" + release.sha + ".env\n"
        "UnsetEnvironment=POSTGRES_URL DATABASE_URL DATABASE_URL_UNPOOLED VERCEL_ENV ENTRY_ALLOW_PREVIEW_DB_MIGRATIONS NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH\n"
        "ExecStart=" + NODE + " lib/db/migrate.ts\n"
        "KillMode=control-group\n"
        "TimeoutStartSec=120s\nTimeoutStopSec=10s\n"
        "RemainAfterExit=no\nRestart=no\n"
        "NoNewPrivileges=yes\nProtectHome=yes\nProtectSystem=strict\nPrivateTmp=yes\n"
        "StandardOutput=null\nStandardError=null\n"
    ).encode("utf-8")


def unit_digest(unit: str) -> str:
    # Unit names derive only from validated immutable source SHA strings.
    _valid_unit(unit)
    try:
        protected_ancestors(UNIT_ROOT)
        fd = os.open(UNIT_ROOT / unit, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0
                    or st.st_mode & 0o022 or st.st_nlink != 1
                    or not 0 < st.st_size <= 32768):
                raise Refused("unsafe installed unit")
            raw = f.read(32769)
            if len(raw) != st.st_size:
                raise Refused("installed unit changed during read")
        return hashlib.sha256(raw).hexdigest()
    except OSError as exc:
        raise Refused("registered unit unavailable") from exc


def show_unit(unit: str, *, reader=None) -> dict[str, str]:
    _valid_unit(unit)
    from systemd_observation import read_command
    reader = reader or read_command
    raw = reader([SYSTEMCTL, "show", "--no-pager", "--all", unit,
                  *["--property=" + k for k in SHOW_KEYS]])
    out = {}
    for line in raw.splitlines():
        key, sep, value = line.partition("=")
        if not sep or key not in SHOW_KEYS or key in out:
            raise Refused("malformed registered unit observation")
        out[key] = value
    if set(out) != set(SHOW_KEYS):
        raise Refused("incomplete registered unit observation")
    return out


MIGRATION_UID = 993
MIGRATION_GID = 984


def _mode_permits(st, required: int) -> bool:
    # With no supplementary groups and no extended access ACL, POSIX chooses
    # exactly one permission class, not the union of all three.
    shift = 6 if st.st_uid == MIGRATION_UID else (3 if st.st_gid == MIGRATION_GID else 0)
    return ((stat.S_IMODE(st.st_mode) >> shift) & required) == required


def migration_executor_access(release: Release, *, lstat=os.lstat,
                              listxattr=os.listxattr, getpwuid=pwd.getpwuid,
                              getgrouplist=os.getgrouplist) -> None:
    """Fail closed before stopping the web if the dedicated user cannot
    traverse/read known exact migration inputs with ordinary POSIX rights.
    Do not chmod/chown, inspect credentials, impersonate or run the migration.
    Extended ACLs are not interpreted. Complete dependency resolution and
    actual unprivileged service execution still need independent rehearsal.
    """
    try:
        identity = getpwuid(MIGRATION_UID)
        if (identity.pw_uid != MIGRATION_UID or identity.pw_gid != MIGRATION_GID
                or set(getgrouplist(identity.pw_name, MIGRATION_GID)) != {MIGRATION_GID}):
            raise Refused("dedicated migration executor not verified")
        paths = ((Path(NODE), False, 5),
                 (capsule_directory(release) / "lib/db/migrate.ts", False, 4),
                 (capsule_directory(release) / "lib/db/migrations", True, 5),
                 (capsule_directory(release) / "lib/db/migrations/meta/_journal.json", False, 4))
        for path, directory, required in paths:
            for part in reversed((path, *path.parents)):
                st = lstat(part)
                is_directory = part != path or directory
                if (not (stat.S_ISDIR(st.st_mode) if is_directory else stat.S_ISREG(st.st_mode))
                        or "system.posix_acl_access" in listxattr(part, follow_symlinks=False)
                        or not _mode_permits(st, required if part == path else 1)):
                    raise Refused("dedicated migration executor cannot read/traverse exact inputs")
    except (OSError, KeyError) as exc:
        raise Refused("dedicated migration executor access unverifiable") from exc


def _capsule_metadata(path: Path, directory: bool):
    st = path.lstat()
    if (st.st_uid != 0 or st.st_gid != MIGRATION_GID
            or stat.S_IMODE(st.st_mode) != (0o550 if directory else 0o440)
            or (not stat.S_ISDIR(st.st_mode) if directory else not stat.S_ISREG(st.st_mode))
            or (not directory and st.st_nlink != 1)
            or "system.posix_acl_access" in os.listxattr(path, follow_symlinks=False)):
        raise Refused("unsafe migration capsule member")


def _read_capsule(path: Path, limit: int, metadata) -> bytes:
    metadata(path, False)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        first = os.fstat(stream.fileno())
        if not stat.S_ISREG(first.st_mode) or not 0 <= first.st_size <= limit:
            raise Refused("migration capsule file exceeds bound")
        value = stream.read(limit + 1)
        final = os.fstat(stream.fileno())
        def ident(st):
            return st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns, st.st_mtime_ns
        if len(value) != first.st_size or ident(first) != ident(final) or ident(final) != ident(path.lstat()):
            raise Refused("migration capsule member changed")
    metadata(path, False)
    return value


def _verify_capsule(root: Path, source_sha: str, digest: str, *, metadata=_capsule_metadata):
    """Read and verify the entire independent owner-registered capsule manifest.

    The only production entry point below derives its root from the source SHA.
    No path/metadata verifier is supplied by the caller in production.
    """
    from release_supervisor import _unique
    from migration_capsule import MAX_FILE, MAX_TOTAL
    try:
        metadata(root, True)
        manifest_path = root / "CAPSULE_MANIFEST.json"
        raw = _read_capsule(manifest_path, 1024 * 1024, metadata)
        if hashlib.sha256(raw).hexdigest() != digest:
            raise Refused("registered migration capsule manifest mismatch")
        doc = json.loads(raw, object_pairs_hook=_unique)
        if type(doc) is not dict or set(doc) != {"release_sha", "files"} or doc["release_sha"] != source_sha:
            raise Refused("migration capsule source mismatch")
        files = doc["files"]
        required = {"package.json", "lib/db/migrate.ts",
                    "lib/db/migration-environment-policy.ts",
                    "lib/db/legacy-migration-reconciliation-policy.ts",
                    "lib/db/migrations/meta/_journal.json",
                    "node_modules/drizzle-orm/package.json", "node_modules/postgres/package.json"}
        if type(files) is not dict or not required <= set(files) or not 0 < len(files) <= 5000:
            raise Refused("incomplete migration capsule")
        dirs = set()
        size = 0
        for name, spec in files.items():
            if (type(name) is not str or name == "CAPSULE_MANIFEST.json"
                    or any(x in ("", ".", "..") for x in name.split("/"))
                    or type(spec) is not dict or set(spec) != {"bytes", "sha256"}
                    or type(spec["bytes"]) is not int or not 0 <= spec["bytes"] <= MAX_FILE
                    or type(spec["sha256"]) is not str or not HEX64.fullmatch(spec["sha256"])):
                raise Refused("invalid migration capsule manifest member")
            size += spec["bytes"]
            for parent in Path(name).parents:
                if parent != Path("."):
                    dirs.add(parent.as_posix())
        if size > MAX_TOTAL:
            raise Refused("migration capsule exceeds bound")
        actual_files, actual_dirs = set(), set()
        def failed(error):
            raise error
        for parent, child_dirs, child_files in os.walk(root, followlinks=False, onerror=failed):
            for child in child_dirs:
                path = Path(parent) / child
                metadata(path, True)
                actual_dirs.add(path.relative_to(root).as_posix())
                if len(actual_dirs) > len(dirs):
                    raise Refused("unexpected migration capsule directories")
            for child in child_files:
                path = Path(parent) / child
                metadata(path, False)
                actual_files.add(path.relative_to(root).as_posix())
                if len(actual_files) > len(files) + 1:
                    raise Refused("unexpected migration capsule files")
        if actual_files != set(files) | {"CAPSULE_MANIFEST.json"} or actual_dirs != dirs:
            raise Refused("migration capsule tree membership mismatch")
        for name, spec in files.items():
            value = _read_capsule(root / name, spec["bytes"], metadata)
            if len(value) != spec["bytes"] or hashlib.sha256(value).hexdigest() != spec["sha256"]:
                raise Refused("migration capsule member digest mismatch")
        if _read_capsule(manifest_path, 1024 * 1024, metadata) != raw:
            raise Refused("migration capsule manifest changed")
    except (OSError, ValueError, TypeError) as exc:
        raise Refused("migration capsule unavailable or invalid") from exc


def verify_migration_capsule(release: Release, digest: str):
    root = capsule_directory(release)
    protected_ancestors(root)
    # Existing access check separately establishes actual UID/GID and
    # no supplementary groups; these ancestor checks cover all inputs
    # because every member of the capsule is root:984 mode 0440/0550.
    for parent in root.parents:
        if ("system.posix_acl_access" in os.listxattr(parent, follow_symlinks=False)
                or not _mode_permits(parent.lstat(), 1)):
            raise Refused("migration capsule parent inaccessible")
    _verify_capsule(root, release.sha, digest)


def migration_env_check(release: Release) -> None:
    # Only ownership/permission metadata. Never open or print credentials.
    from host_adapter import protected_path
    protected_path(Path("/etc/entry-release-v2") / ("migration-" + release.sha + ".env"), file=True)


def effect_command(verb: str, unit: str) -> None:
    # No --no-block, --force, daemon-reload, enable, kill, restart or reset.
    _valid_unit(unit)
    if verb not in ("start", "stop"):
        raise Refused("unexpected release service effect")
    try:
        subprocess.run([SYSTEMCTL, verb, unit], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       cwd="/", env=ENV, close_fds=True, check=True, timeout=125)
    except (OSError, subprocess.SubprocessError) as exc:
        # The manager may have accepted a job even when this process dies.
        # Never retry here; independent observers reconcile the pending phase.
        raise Refused("service effect acknowledgement unavailable") from exc


class FixedSystemdEffects:
    """Callable only within the actual operator adapter's held effect guard.

    hold_effect is a separately trusted context manager that must validate the
    exact intent, generation, phase, durable pending state, fence and relevant
    external proofs atomically, and maintain the fence through the effect.
    There is no bundled guard, fake receipt or CLI to bypass that authority.
    Injected implementations below are for native unit fixtures only.
    """
    def __init__(self, registered: RegisteredUnits,
                 hold_effect: Callable[[Intent, str, str], ContextManager[None]],
                 *, digest=unit_digest, show=show_unit, observation=observe,
                 run=effect_command, marker_check=marker, empty_check=cgroup_empty,
                 env_check=migration_env_check, access_check=migration_executor_access,
                 capsule_check=None):
        self.reg = registered
        self.hold = hold_effect
        self.digest = digest
        self.show = show
        self.observe = observation
        self.run = run
        self.marker = marker_check
        self.empty = empty_check
        self.env_check = env_check
        self.access_check = access_check
        self.capsule_check = capsule_check or verify_migration_capsule

    def _unit(self, unit: str, digest: str, release: Release, *, migration=False):
        self.marker(release)
        if self.digest(unit) != digest:
            raise Refused("registered unit digest mismatch")
        meta = self.show(unit)
        if (meta["Id"] != unit or meta["LoadState"] != "loaded"
                or meta["FragmentPath"] != str(UNIT_ROOT / unit)
                or meta["DropInPaths"] != "" or meta["NeedDaemonReload"] != "no"
                or meta["WorkingDirectory"] != str(capsule_directory(release) if migration else release.cwd)
                or meta["KillMode"] != "control-group" or meta["Job"] != ""):
            raise Refused("registered unit loaded identity mismatch")
        if migration:
            expected = {"User": "993", "Group": "984", "Type": "oneshot",
                        "Restart": "no", "UnitFileState": "static",
                        "RemainAfterExit": "no", "ActiveState": "inactive",
                        "SubState": "dead", "MainPID": "0"}
            if (digest != hashlib.sha256(migration_unit_source(release)).hexdigest()
                    or any(meta[k] != v for k, v in expected.items())):
                raise Refused("migration unit is not the fixed unused oneshot")
        elif meta["User"] != "entryapp":
            raise Refused("web unit user mismatch")
        # Observe loaded state and exact installed content; reject a changed
        # registered file between the two observations. A real operator guard
        # serializes root configuration changes through this boundary.
        if self.digest(unit) != digest:
            raise Refused("registered unit changed during observation")
        return meta

    def _state(self, release: Release, expected: str):
        result = self.observe(release)
        if (result.get("state") != expected or result.get("release") != release.sha
                or result.get("port") != release.port or result.get("unit") != release.unit):
            raise Refused("local release boundary not verified")

    def check_preflight(self, intent: Intent, generation: str, *, already_stopped: bool = False) -> None:
        """Read-only registered inputs check before the owner closes admission.

        This is one part of the separately trusted preflight, not a ready
        receipt. The host guard must still establish artifact, migration-source,
        backup policy, legacy writer inventory and actual executor conformance.
        The checks are repeated at the stop and migration effect boundaries.
        """
        if (intent != self.reg.intent or generation != self.reg.generation
                or type(already_stopped) is not bool):
            raise Refused("registered preflight identity mismatch")
        with self.hold(intent, generation, "preflight"):
            prev, target = self.reg.predecessor, self.reg.candidate
            self._unit(prev.unit, self.reg.predecessor_unit_sha256, prev)
            target_meta = self._unit(target.unit, self.reg.candidate_unit_sha256, target)
            self._unit(self.reg.migration_unit, self.reg.migration_unit_sha256,
                       target, migration=True)
            self.env_check(target)
            self.access_check(target)
            self.capsule_check(target, self.reg.migration_manifest_sha256)
            if (target_meta["ActiveState"] != "inactive"
                    or target_meta["SubState"] != "dead"
                    or target_meta["MainPID"] != "0" or not self.empty(target)):
                raise Refused("candidate already active or unverifiable")
            if already_stopped:
                # Only the independently authorized first-adoption controller
                # may select this observation. It supplies the actual closed
                # admission and prior-state proof; no stop/start is implied.
                self._state(prev, "stopped-local")
                self._state(target, "stopped-local")
            else:
                self._state(prev, "unit-local-listener-present")

    def apply(self, intent: Intent, generation: str, step: str) -> None:
        if intent != self.reg.intent or generation != self.reg.generation or step not in EFFECTS:
            raise Refused("registered effect identity mismatch")
        # The trusted boundary must retain ownership for the complete call.
        with self.hold(intent, generation, step):
            prev, target = self.reg.predecessor, self.reg.candidate
            self._unit(prev.unit, self.reg.predecessor_unit_sha256, prev)
            target_meta = self._unit(target.unit, self.reg.candidate_unit_sha256, target)
            # Reject queued or transitioning work for all three registered
            # units, even if the migration invocation was observed earlier.
            self._unit(self.reg.migration_unit, self.reg.migration_unit_sha256,
                       target, migration=True)
            if step in ("stop_predecessor_web", "migrate"):
                # Prove ordinary dedicated-executor access before making the
                # web unavailable. Exact dependency proof stays with the guard.
                self.env_check(target)
                self.access_check(target)
                self.capsule_check(target, self.reg.migration_manifest_sha256)
            if step == "stop_predecessor_web":
                # The shared port is occupied by the predecessor, so check
                # the candidate cgroup separately before stopping anything.
                if (target_meta["ActiveState"] != "inactive"
                        or target_meta["SubState"] != "dead"
                        or target_meta["MainPID"] != "0" or not self.empty(target)):
                    raise Refused("candidate already active or unverifiable")
                self._state(prev, "unit-local-listener-present")
                self.run("stop", prev.unit)
                return
            self._state(prev, "stopped-local")
            self._state(target, "stopped-local")
            if step == "migrate":
                self.run("start", self.reg.migration_unit)
            else:
                self.run("start", target.unit)
        # Do not emit COMPLETE or interpret systemctl success as the
        # migration journal, readiness, public routing or admission proof.
