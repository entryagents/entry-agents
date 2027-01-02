"""Inert owner-reviewed Entry release controller installation.

This is not deployment authority. It seals only a complete reviewed source
bundle, under a separate versioned directory; it never runs that source,
changes the existing launcher, or configures the database, services or ingress.
Run with an independently reviewed exact manifest SHA-256 as root.
"""
from __future__ import annotations
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile

BASE = Path("/opt/entry-release-v2")
INSTALL_ROOT = BASE / "operator"
CONFIG_ROOT = Path("/etc/entry-release-v2")
STATE_ROOT = Path("/var/lib/entry-release-v2")
LEGACY_LOCK = Path("/etc/entry-release/promoter.lock")
FLAGS_ROOT = Path("/var/lib/entry-release-flags")
MANIFEST = "manifest.json"
SHA = re.compile(r"[0-9a-f]{64}\Z")
REQUIRED = frozenset({"owner_host_controller.py", "host_adapter.py",
                      "release_supervisor.py", "systemd_effects.py",
                      "systemd_observation.py", "database_evidence.py",
                      "paired_backup.py", "database_writer_fence.py",
                      "migration_capsule.py", "candidate_permissions.py", "candidate_wrapper.py",
                      "first_adoption.py", "adoption_consumers.py", "dormant_credentials.py", "scoped_role_onboarding.py",
                      "role_onboarding_plan.py"})
OPTIONAL = frozenset()
MAX_FILE = 1024 * 1024
MAX_MANIFEST = 16384

class Refused(RuntimeError):
    pass

def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Refused("duplicate manifest key")
        result[key] = value
    return result

def check_dir(path, owner=0, boundary=Path("/"), *, private=False):
    if not path.is_absolute() or ".." in path.parts:
        raise Refused("unsafe directory path")
    while True:
        st = path.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != owner or st.st_mode & 0o022:
            raise Refused("unprotected directory ancestry")
        if private and st.st_mode & 0o077:
            raise Refused("directory not private")
        private = False
        if path == boundary:
            return
        if path == path.parent:
            raise Refused("directory outside trusted ancestry")
        path = path.parent

def secure_read(directory, name, limit, owner=0):
    if "/" in name or name in {".", ".."}:
        raise Refused("invalid source name")
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                 dir_fd=directory)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != owner or
                st.st_mode & 0o022 or st.st_nlink != 1 or not 0 < st.st_size <= limit):
            raise Refused("unsafe reviewed source file")
        raw = f.read(limit + 1)
        after = os.fstat(f.fileno())
        ident = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_ctime_ns, s.st_mtime_ns)
        if len(raw) != st.st_size or ident(st) != ident(after):
            raise Refused("reviewed source changed during read")
        return raw

def load_bundle(source, approved_sha, *, owner=0, boundary=Path("/")):
    if not SHA.fullmatch(approved_sha):
        raise Refused("invalid independent manifest digest")
    check_dir(source, owner, boundary)
    fd = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        raw = secure_read(fd, MANIFEST, MAX_MANIFEST, owner)
        if hashlib.sha256(raw).hexdigest() != approved_sha:
            raise Refused("manifest bytes not independently approved")
        try:
            doc = json.loads(raw, object_pairs_hook=unique)
        except (ValueError, UnicodeError) as exc:
            raise Refused("invalid manifest") from exc
        if (type(doc) is not dict or set(doc) != {"version", "files"} or
                type(doc["version"]) is not int or doc["version"] != 1 or
                type(doc["files"]) is not dict):
            raise Refused("invalid manifest")
        files = doc["files"]
        if not REQUIRED <= set(files) <= REQUIRED | OPTIONAL:
            raise Refused("missing or unexpected controller module")
        if set(os.listdir(fd)) != set(files) | {MANIFEST}:
            raise Refused("unregistered bundle files")
        bundle = {MANIFEST: raw}
        for name, digest in sorted(files.items()):
            if type(digest) is not str or not SHA.fullmatch(digest):
                raise Refused("invalid reviewed file hash")
            content = secure_read(fd, name, MAX_FILE, owner)
            if hashlib.sha256(content).hexdigest() != digest:
                raise Refused("source hash mismatch")
            bundle[name] = content
        return bundle
    finally:
        os.close(fd)

def syncdir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def ensure_private_dir(path, *, owner=0, boundary=Path("/"), private=True):
    check_dir(path.parent, owner, boundary)
    try:
        path.mkdir(mode=0o700 if private else 0o755)
        os.chmod(path, 0o700 if private else 0o755)
    except FileExistsError:
        pass
    check_dir(path, owner, boundary, private=private)

def write_file(path, content):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
    with os.fdopen(fd, "wb") as f:
        f.write(content)
        f.flush()
        os.fsync(f.fileno())

def verify_installed(path, bundle, owner, boundary):
    check_dir(path, owner, boundary, private=True)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if set(os.listdir(fd)) != set(bundle):
            raise Refused("existing installation differs")
        for name, raw in bundle.items():
            installed = secure_read(fd, name, MAX_FILE, owner)
            meta = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if installed != raw or stat.S_IMODE(meta.st_mode) != 0o400:
                raise Refused("existing installation differs")
    finally:
        os.close(fd)

def install(source, approved_sha, *, root=INSTALL_ROOT, owner=0, boundary=Path("/")):
    # Validate every byte before creating even the installer directories.
    bundle = load_bundle(source, approved_sha, owner=owner, boundary=boundary)
    ensure_private_dir(root.parent, owner=owner, boundary=boundary, private=False)
    ensure_private_dir(root, owner=owner, boundary=boundary)
    lockpath = root / ".install.lock"
    lock = os.open(lockpath, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        st = os.fstat(lock)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != owner or st.st_nlink != 1
                or stat.S_IMODE(st.st_mode) != 0o600):
            raise Refused("unsafe installation lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        destination = root / approved_sha
        if destination.exists() or destination.is_symlink():
            verify_installed(destination, bundle, owner, boundary)
            return destination
        staging = Path(tempfile.mkdtemp(prefix=".stage-", dir=root))
        try:
            for name, data in bundle.items():
                write_file(staging / name, data)
            os.chmod(staging, 0o500)
            verify_installed(staging, bundle, owner, boundary)
            syncdir(staging)
            # All installer calls serialize under the fixed protected lock.
            # Other unprivileged users cannot create names in root.
            if destination.exists() or destination.is_symlink():
                raise Refused("installation destination changed")
            os.rename(staging, destination)
            syncdir(root)
        finally:
            if staging.exists():
                os.chmod(staging, 0o700)
                shutil.rmtree(staging)
        return destination
    finally:
        os.close(lock)

def metadata_preflight():
    # Nothing is opened or read, including secret files. Missing/unsafe entries
    # are reported by public fixed label only. It is not a deploy-ready proof.
    candidates = [
        ("intent", CONFIG_ROOT / "intent.json", False),
        ("plans", CONFIG_ROOT / "plans", True),
        ("database identity", CONFIG_ROOT / "db-evidence.json", False),
        ("database services", CONFIG_ROOT / "db-services.conf", False),
        ("database writer fence", CONFIG_ROOT / "database-writer-fence.json", False),
        ("writer fence services", CONFIG_ROOT / "fence-services.conf", False),
        ("backup recipient", CONFIG_ROOT / "backup-age-recipient", False),
        ("backup signer", CONFIG_ROOT / "backup-signing.key", False),
        ("backup verifier", CONFIG_ROOT / "backup-verifier.pub", False),
        ("release state", STATE_ROOT, True),
        ("maintenance flags", FLAGS_ROOT, True),
        ("canonical release lock", LEGACY_LOCK, False),
    ]
    issues = []
    for label, path, directory in candidates:
        try:
            if directory:
                check_dir(path, private=path != FLAGS_ROOT)
            else:
                check_dir(path.parent)
                m = path.lstat()
                if (not stat.S_ISREG(m.st_mode) or m.st_uid != 0 or m.st_nlink != 1
                        or m.st_mode & 0o077 or (m.st_size <= 0 and path != LEGACY_LOCK)):
                    raise Refused("unprotected enrollment")
        except (OSError, Refused):
            issues.append(label)
    return issues

def main():
    p = argparse.ArgumentParser(description="Install inactive reviewed controller bundle; never deploy")
    p.add_argument("source", type=Path)
    p.add_argument("approved_manifest_sha256")
    args = p.parse_args()
    try:
        if os.geteuid() != 0:
            raise Refused("root administrator required")
        path = install(args.source, args.approved_manifest_sha256)
        print(f"Inactive verified controller installed: {path}")
        issues = metadata_preflight()
        if issues:
            print("Missing or unsafe enrollment metadata: " + ", ".join(issues))
        else:
            print("Enrollment metadata present; actual authorization and readiness not verified.")
        return 0
    except (Refused, OSError, ValueError):
        print("Controller installation refused; existing release unchanged.")
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
